import { and, eq, type SQL, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { one } from "@/lib/db/one";
import {
  environments,
  type NewRun,
  projects,
  type runKindEnum,
  runs,
  users,
} from "@/lib/db/schema";
import type { CodedRunError } from "@/lib/disk/types";
import { qualifiedEnvName } from "@/lib/nav-path";
import {
  notifyRunFailed,
  notifyRunSucceeded,
  recipientsExcept,
} from "@/lib/notifications";

export type CreateRunInput = Omit<
  NewRun,
  | "id"
  | "status"
  | "output"
  | "errorMessage"
  | "errorCode"
  | "errorParams"
  | "completedAt"
  | "runAt"
> & { runAt?: Date };

/** Inserts a `started` run with `executor` (db, or a transaction). */
export async function insertRun(
  executor: Pick<typeof db, "insert">,
  input: CreateRunInput
): Promise<string> {
  const row = one(
    await executor
      .insert(runs)
      .values({
        ...input,
        runAt: input.runAt ?? new Date(),
        status: "started",
        output: "",
      })
      .returning({ id: runs.id }),
    "run"
  );
  return row.id;
}

export async function createRun(input: CreateRunInput): Promise<string> {
  return insertRun(db, input);
}

// Hard cap on stored run output. Bounds the row size and, more importantly,
// the per-poll serialization cost in the SSE stream (which re-reads the whole
// blob each tick — unbounded growth makes that O(n²) over a run's life).
const MAX_OUTPUT_CHARS = 262144; // ~256 KB

export async function appendRunOutput(
  runId: string,
  line: string
): Promise<void> {
  const ts = new Date().toISOString();
  const formatted = `[${ts}] ${line}\n`;
  // Keep the tail (most recent lines). `right` counts characters, so it's
  // multibyte-safe; it may clip the oldest retained line, which is acceptable
  // for a scrolling log.
  await db
    .update(runs)
    .set({
      output: sql`right(${runs.output} || ${formatted}, ${MAX_OUTPUT_CHARS})`,
    })
    .where(eq(runs.id, runId));
}

/**
 * Appends `line` only when the run is still `started` with nothing logged
 * yet, as one statement: true for the one delivery of a job that may run
 * its work, false for any later one (a job redelivered after the worker
 * stopped during it, or a run already closed).
 */
export async function claimRun(runId: string, line: string): Promise<boolean> {
  const formatted = `[${new Date().toISOString()}] ${line}\n`;
  const claimed = await db
    .update(runs)
    .set({ output: formatted })
    .where(
      and(eq(runs.id, runId), eq(runs.status, "started"), eq(runs.output, ""))
    )
    .returning({ id: runs.id });
  return claimed.length > 0;
}

/**
 * `onlyIfStarted` makes the transition conditional on the run still being
 * `started`, so a job redelivered after the run was closed (provision runs)
 * can't flip a failed run to success or vice versa.
 */
export type FinishRunOptions = {
  onlyIfStarted?: boolean;
  /**
   * completeRun only: false for a run that ends without doing its work (a
   * superseded deploy), so nobody is told it succeeded.
   */
  notify?: boolean;
};

function finishWhere(runId: string, opts: FinishRunOptions): SQL | undefined {
  return opts.onlyIfStarted
    ? and(eq(runs.id, runId), eq(runs.status, "started"))
    : eq(runs.id, runId);
}

/**
 * Returns false only when a guarded (`onlyIfStarted`) call changed nothing.
 * Unguarded calls keep the plain update every other run kind relies on.
 */
export async function completeRun(
  runId: string,
  opts: FinishRunOptions = {}
): Promise<boolean> {
  const update = db
    .update(runs)
    .set({ status: "success", completedAt: new Date() })
    .where(finishWhere(runId, opts));
  if (!opts.onlyIfStarted) {
    await update;
  } else if ((await update.returning({ id: runs.id })).length === 0) {
    // The run was already closed: nothing changed, so don't notify again.
    return false;
  }
  if (opts.notify !== false) await notifyRunOutcome(runId, "succeeded");
  return true;
}

export async function failRun(
  runId: string,
  error: string | CodedRunError,
  opts: FinishRunOptions = {}
): Promise<boolean> {
  const coded = typeof error === "string" ? null : error;
  const errorMessage = typeof error === "string" ? error : error.message;
  const update = db
    .update(runs)
    .set({
      status: "failed",
      errorMessage,
      errorCode: coded?.code ?? null,
      errorParams: coded?.params ?? null,
      completedAt: new Date(),
    })
    .where(finishWhere(runId, opts));
  if (!opts.onlyIfStarted) {
    await update;
  } else if ((await update.returning({ id: runs.id })).length === 0) {
    // The run was already closed: nothing changed, so don't notify again.
    return false;
  }

  await notifyRunOutcome(runId, "failed");
  return true;
}

type RunKind = (typeof runKindEnum.enumValues)[number];

/**
 * The run kinds whose outcome is news to a person: ops work. `test` runs are
 * QA results (recorded by the dozen) and legacy rows have no kind.
 */
const NOTIFIED_RUN_KINDS: ReadonlySet<RunKind> = new Set<RunKind>([
  "deploy",
  "backup",
  "restore",
  "mock_time",
  "release",
  "provision",
  "teardown",
]);

/**
 * Tells who cares that a run finished: the user who started it; for a deploy
 * nobody started (an auto-deploy), the environment's owner and the user whose
 * email is the deploy's `triggeredBy`. Each recipient is re-checked against
 * the project (createNotification). Best-effort: a notification error never
 * masks the run's own outcome.
 */
async function notifyRunOutcome(
  runId: string,
  outcome: "succeeded" | "failed"
): Promise<void> {
  try {
    const [run] = await db
      .select({
        userId: runs.userId,
        environmentId: runs.environmentId,
        description: runs.description,
        kind: runs.kind,
        triggeredBy: runs.triggeredBy,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);
    if (!run?.kind || !NOTIFIED_RUN_KINDS.has(run.kind)) return;
    if (!run.userId && run.kind !== "deploy") return;
    // The notification links to the environment's readable URL, so pull the
    // owning project's key alongside the env slug in one join.
    const [env] = await db
      .select({
        name: environments.name,
        ownerId: environments.ownerId,
        projectId: projects.id,
        projectName: projects.name,
        slug: environments.slug,
        projectKey: projects.key,
      })
      .from(environments)
      .innerJoin(projects, eq(projects.id, environments.projectId))
      .where(eq(environments.id, run.environmentId))
      .limit(1);
    if (!env) return;
    const recipients = run.userId
      ? [run.userId]
      : recipientsExcept(
          [env.ownerId, await userIdByEmail(run.triggeredBy)],
          null
        );
    const notify = outcome === "failed" ? notifyRunFailed : notifyRunSucceeded;
    for (const userId of recipients) {
      await notify({
        userId,
        projectId: env.projectId,
        projectKey: env.projectKey,
        envSlug: env.slug,
        runId,
        environmentName: qualifiedEnvName(env.name, env.projectName),
        description: run.description,
        kind: run.kind,
      });
    }
  } catch (error) {
    console.error(`Failed to emit run-${outcome} notification:`, error);
  }
}

/**
 * The Menara user whose email is an auto-deploy's `triggeredBy` (a commit
 * author's email; a forge login matches nobody), compared case-insensitively.
 */
export async function userIdByEmail(
  triggeredBy: string | null
): Promise<string | null> {
  if (!triggeredBy?.includes("@")) return null;
  const [user] = await db
    .select({ id: users.id })
    .from(users)
    .where(sql`lower(${users.email}) = lower(${triggeredBy})`)
    .limit(1);
  return user?.id ?? null;
}
