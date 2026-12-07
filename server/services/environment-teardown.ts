import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { closeDbClientSessions } from "@/lib/db-client/registry";
import { canOrg } from "@/lib/permissions";
import { enqueue } from "@/lib/queue";
import { failRun } from "@/lib/run-progress";
import { TEARDOWN_ERRORS, type TeardownErrorCode } from "@/lib/teardown/errors";
import { buildTeardownPlan } from "@/lib/teardown/plan";
import {
  CANCELLABLE_DONE_KINDS,
  cancelTeardownSteps,
  confirmTeardownEscrowedDeletion,
  environmentBusy,
  latestTeardownRunId,
  listTeardownSteps,
  loadTeardownSubject,
  saveTeardownSteps,
  startTeardownRun,
  teardownState,
} from "@/lib/teardown/repository";
import { CodedHTTPException, notFound } from "@/server/errors";
import {
  approvedScopeActor,
  type DatabaseActor,
  scopeActor,
  sessionActor,
} from "@/server/services/database-actor";
import { escrowRefusal } from "@/server/services/environments";

// Deleting an environment for good (lib/teardown, lib/jobs/teardown): who
// may, the confirmations, and the refusals that come before any step is
// planned. A refusal is coded (TEARDOWN_ERRORS); the client shows its own
// text for the code.
//
// - Project environment:delete: engineers of the project, and org admins
//   (their job role holds the engineer set on every project).
// - Production (`kind = 'prod'`): only an org admin (server:manage), who must
//   also send `confirmProduction: true`.
// - Escrowed variables: the guard of the row-only delete
//   (integration:manage + confirmEscrowedDeletion).
// - Busy or running: refused before the plan is built, since saving steps
//   replaces every step that is not done, a running one too.
//
// An agent (the `…For(scope)` variants) acts on the approval its call
// consumed: it stands in for the typed confirms (the name, production), and
// when decided with a strong sign-in for the strong sign-in the production
// and escrow rights need.

export const startTeardownSchema = z.object({
  confirmName: z.string().max(200),
  confirmProduction: z.boolean().optional(),
  confirmEscrowedDeletion: z.boolean().optional(),
});
export type StartTeardownInput = z.infer<typeof startTeardownSchema>;

export const retryTeardownSchema = z.object({
  confirmEscrowedDeletion: z.boolean().optional(),
});
export type RetryTeardownInput = z.infer<typeof retryTeardownSchema>;

type Status = 403 | 409 | 422;

function refusal(status: Status, code: TeardownErrorCode): never {
  throw new CodedHTTPException(status, code, TEARDOWN_ERRORS[code]);
}

/** Who acts for the teardown, given the environment's kind. */
async function subjectFor(
  environmentId: string,
  orgRole: string | null | undefined
) {
  const subject = (await loadTeardownSubject(environmentId)) ?? notFound();
  const admin = canOrg(orgRole, { server: ["manage"] });
  const production = subject.kind === "prod";
  if (production && !admin) refusal(403, "environmentIsProduction");
  return { subject, production };
}

/** Opens the run and queues the job; a job that cannot be queued closes it. */
async function queueRun(
  environmentId: string,
  userId: string,
  mode: "start" | "retry",
  beforeQueue?: () => Promise<void>
): Promise<{ runId: string }> {
  const started = await startTeardownRun(environmentId, userId, mode);
  if ("refusal" in started) refusal(409, started.refusal);
  // DB client sessions would keep working on databases the teardown is
  // taking apart: close them (rolling back what they held).
  await closeDbClientSessions(environmentId);
  try {
    await beforeQueue?.();
    await enqueue("environment/teardown.requested", {
      environmentId,
      runId: started.runId,
    });
  } catch (error) {
    // Without a job the run would stay `started` and refuse every retry.
    await failRun(started.runId, "The teardown could not be started", {
      onlyIfStarted: true,
    });
    throw error;
  }
  return { runId: started.runId };
}

/** The teardown rows: names and ids, `production` only when it is true. */
async function recordTeardown(
  actor: DatabaseActor,
  actorId: string,
  action: "teardownStarted" | "teardownRetried" | "teardownCancelled",
  environmentId: string,
  subject: { name: string },
  production: boolean,
  extra: Record<string, string> = {}
): Promise<void> {
  await recordActivity({
    actorId,
    action: `environment.${action}`,
    entityType: "environment",
    entityId: environmentId,
    data: {
      environment: subject.name,
      ...(production ? { production: "true" } : {}),
      ...extra,
      ...viaActivityData(actor.via),
    },
  });
}

/**
 * Starts a full teardown: checks the confirmations, plans the steps and
 * queues the job. A teardown that already got somewhere (a step is done) is
 * not planned again: the client resumes it with retryTeardown.
 */
export async function startTeardown(
  environmentId: string,
  input: StartTeardownInput
): Promise<{ runId: string }> {
  return startTeardownAs(sessionActor, environmentId, input);
}

/**
 * startTeardown for a scope (an agent's): the approval the call consumed is
 * the typed confirm; without one the name is not confirmed.
 */
export async function startTeardownFor(
  scope: AccessScope,
  environmentId: string,
  input: Pick<StartTeardownInput, "confirmEscrowedDeletion">,
  via?: WriteVia
): Promise<{ runId: string }> {
  return startTeardownAs(await approvedScopeActor(scope, via), environmentId, {
    confirmName: "",
    ...input,
  });
}

async function startTeardownAs(
  actor: DatabaseActor,
  environmentId: string,
  input: StartTeardownInput
): Promise<{ runId: string }> {
  const user = await actor.require(
    { environmentId },
    { environment: ["delete"] }
  );
  const orgRole = user.grantRole;
  const { subject, production } = await subjectFor(environmentId, orgRole);
  if (!user.approved && input.confirmName !== subject.name) {
    refusal(422, "confirmNameMismatch");
  }
  if (production && !user.approved && input.confirmProduction !== true) {
    refusal(422, "productionConfirmRequired");
  }
  const escrowConfirmed =
    input.confirmEscrowedDeletion === true &&
    canOrg(orgRole, { integration: ["manage"] });
  if (subject.hasEscrowedVariables && !escrowConfirmed) {
    throw await escrowRefusal();
  }

  const state = await teardownState(environmentId);
  if (state.running || state.progressed) refusal(409, "teardownRunning");
  if (await environmentBusy(environmentId)) refusal(409, "environmentBusy");

  const plan = (await buildTeardownPlan(environmentId)) ?? notFound();
  if ("refusal" in plan) refusal(409, plan.refusal);
  // The delete step checks escrow again when it runs (a variable may be
  // escrowed meanwhile); it deletes escrowed variables only on this
  // confirmation.
  const steps = escrowConfirmed
    ? plan.steps.map((step) =>
        step.kind === "delete_environment"
          ? { ...step, params: { confirmEscrowedDeletion: true as const } }
          : step
      )
    : plan.steps;
  const run = await queueRun(environmentId, user.userId, "start", () =>
    saveTeardownSteps(environmentId, steps)
  );
  await recordTeardown(
    actor,
    user.userId,
    "teardownStarted",
    environmentId,
    subject,
    production,
    {
      runId: run.runId,
      ...(escrowConfirmed ? { confirmEscrowedDeletion: "true" } : {}),
    }
  );
  return run;
}

/**
 * Resumes a stopped teardown at its first step not done; no re-plan. With
 * `confirmEscrowedDeletion` from an integration:manage caller, the delete
 * step may then delete escrowed variables too (one escrowed after the
 * start stops it); anyone else asking for that is refused as the start is.
 */
export async function retryTeardown(
  environmentId: string,
  input: RetryTeardownInput = {}
): Promise<{ runId: string }> {
  return retryTeardownAs(sessionActor, environmentId, input);
}

/** retryTeardown for a scope (an agent's); the activity row names it. */
export async function retryTeardownFor(
  scope: AccessScope,
  environmentId: string,
  input: RetryTeardownInput,
  via?: WriteVia
): Promise<{ runId: string }> {
  return retryTeardownAs(
    await approvedScopeActor(scope, via),
    environmentId,
    input
  );
}

async function retryTeardownAs(
  actor: DatabaseActor,
  environmentId: string,
  input: RetryTeardownInput
): Promise<{ runId: string }> {
  const user = await actor.require(
    { environmentId },
    { environment: ["delete"] }
  );
  const { subject, production } = await subjectFor(
    environmentId,
    user.grantRole
  );
  const confirmEscrow = input.confirmEscrowedDeletion === true;
  if (confirmEscrow && !user.org.allows({ integration: ["manage"] })) {
    throw await escrowRefusal();
  }
  const state = await teardownState(environmentId);
  if (!state.planned) notFound();
  if (state.running) refusal(409, "teardownRunning");
  if (await environmentBusy(environmentId)) refusal(409, "environmentBusy");
  const run = await queueRun(
    environmentId,
    user.userId,
    "retry",
    confirmEscrow
      ? () => confirmTeardownEscrowedDeletion(environmentId)
      : undefined
  );
  await recordTeardown(
    actor,
    user.userId,
    "teardownRetried",
    environmentId,
    subject,
    production,
    {
      runId: run.runId,
      ...(confirmEscrow ? { confirmEscrowedDeletion: "true" } : {}),
    }
  );
  return run;
}

/**
 * Cancels a teardown that has only checked and archived: its steps go, and
 * the environment takes deploys again. A stack the stop_stack step
 * stopped stays stopped. The open archive is detached and pruned as
 * incomplete later; a new teardown archives afresh.
 */
export async function cancelTeardown(
  environmentId: string
): Promise<{ cancelled: true }> {
  return cancelTeardownAs(sessionActor, environmentId);
}

/** cancelTeardown for a scope (an agent's); the activity row names it. */
export async function cancelTeardownFor(
  scope: AccessScope,
  environmentId: string,
  via?: WriteVia
): Promise<{ cancelled: true }> {
  return cancelTeardownAs(await approvedScopeActor(scope, via), environmentId);
}

async function cancelTeardownAs(
  actor: DatabaseActor,
  environmentId: string
): Promise<{ cancelled: true }> {
  const user = await actor.require(
    { environmentId },
    { environment: ["delete"] }
  );
  const { subject, production } = await subjectFor(
    environmentId,
    user.grantRole
  );
  const result = await cancelTeardownSteps(environmentId);
  if ("nothing" in result) notFound();
  if ("refusal" in result) refusal(409, result.refusal);
  await recordTeardown(
    actor,
    user.userId,
    "teardownCancelled",
    environmentId,
    subject,
    production
  );
  return { cancelled: true };
}

export type TeardownStatus = {
  runId: string | null;
  /** A teardown run is active or a step is running: poll on. */
  running: boolean;
  /** cancelTeardown would succeed: stopped, and only checks/archives done. */
  cancellable: boolean;
  steps: { kind: string; status: string; lastError: string | null }[];
} | null;

/** The teardown's steps (no params) and its newest run; null before any. */
export async function getTeardown(
  environmentId: string
): Promise<TeardownStatus> {
  return teardownStatusAs(sessionActor, environmentId);
}

/** getTeardown for a scope (an agent's read). */
export async function getTeardownFor(
  scope: AccessScope,
  environmentId: string
): Promise<TeardownStatus> {
  return teardownStatusAs(scopeActor(scope), environmentId);
}

async function teardownStatusAs(
  actor: DatabaseActor,
  environmentId: string
): Promise<TeardownStatus> {
  await actor.require({ environmentId }, { project: ["read"] });
  const steps = await listTeardownSteps(environmentId);
  if (steps.length === 0) return null;
  const { running } = await teardownState(environmentId);
  return {
    runId: await latestTeardownRunId(environmentId),
    running,
    cancellable:
      !running &&
      steps.every(
        (step) =>
          step.status !== "done" || CANCELLABLE_DONE_KINDS.has(step.kind)
      ),
    steps: steps.map((step) => ({
      kind: step.kind,
      status: step.status,
      lastError: step.lastError,
    })),
  };
}
