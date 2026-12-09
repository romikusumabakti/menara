import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import type { WriteVia } from "@/lib/activity";
import { runUrl } from "@/lib/assistant/tools/links";
import {
  backupFilenameSchema,
  backupNoteSchema,
  databaseNameSchema,
  serviceActionSchema,
  serviceRoleSchema,
} from "@/lib/validation";
import {
  createDatabaseBackupFor,
  setBackupNoteFor,
} from "@/server/services/backups";
import { createDatabaseFor } from "@/server/services/databases";
import {
  lockEnvironmentFor,
  unlockEnvironmentFor,
} from "@/server/services/deploy-locks";
import { setMockTimeFor } from "@/server/services/mock-time";
import { controlServiceFor } from "@/server/services/services";
import {
  AGENT_ENVIRONMENT_RULE,
  resolveEnvironment,
  resolveProject,
  ToolRefusal,
  type ToolSpec,
  type ViewerRef,
} from "../tool-kit";

// Operations tools: deploy locks, backups, databases, services and the mock
// clock of an environment. Each names the environment as project key + slug,
// resolved inside the viewer's scope; the agent runner (lib/actions) applies
// the agent environment rule and the approval rule on it BEFORE the core
// (the cores do not check them; nothing is queued or written when they
// refuse), then the UI's core runs with the caller's scope and `via`.
// Permission checks, confinement of shared databases and the activity row
// are the cores'. The action registry (lib/actions/areas) defines the tools
// from these specs and cores.

/** An operation's environment, as project key + slug. */
export const environmentTarget = {
  project: z.string().trim().min(1).max(40).describe("Project key, e.g. ACME"),
  environment: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .describe("Environment slug within the project, e.g. qa"),
};

export const lockInput = z.object({
  ...environmentTarget,
  reason: z
    .string()
    .trim()
    .max(500)
    .optional()
    .describe("Optional. Shown to anyone who tries to deploy."),
  expiresAt: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe(
      "ISO-8601 date-time the lock ends, at most 7 days ahead; default 17:00 Asia/Jakarta"
    ),
});
export const unlockInput = z.object(environmentTarget);
export const backupInput = z.object({
  ...environmentTarget,
  database: databaseNameSchema
    .optional()
    .describe("Database to back up; default the environment's own"),
  compress: z.boolean().optional().describe("Gzip the dump; default true"),
  note: backupNoteSchema.optional().describe("A note kept with the backup"),
});
export const backupNoteInput = z.object({
  ...environmentTarget,
  backup: backupFilenameSchema.describe(
    "Backup file name, as the Databases page lists it"
  ),
  note: backupNoteSchema.describe("The note; an empty string clears it"),
});
export const createDatabaseInput = z.object({
  ...environmentTarget,
  database: databaseNameSchema.describe("New database name"),
});
export const controlServiceInput = z.object({
  ...environmentTarget,
  service: serviceRoleSchema.describe("Which service: backend, frontend or db"),
  action: serviceActionSchema,
});
export const mockTimeInput = z.object({
  ...environmentTarget,
  action: z.enum(["travel", "freeze", "advance", "reset"]),
  to: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe("travel: the ISO-8601 date-time to set the clock to"),
  by: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe("advance: an ISO-8601 duration, e.g. PT90M or P3D"),
});

/** An operation's environment: its id, project key and current slug. */
export type OperationEnvironment = {
  id: string;
  project: string;
  slug: string;
};

/** The environment an operation names, without the environment rule. */
export async function resolveOperationEnvironment(
  who: ViewerRef,
  input: { project: string; environment: string }
): Promise<OperationEnvironment> {
  const project = await resolveProject(who, input.project);
  const environment = await resolveEnvironment(project, input.environment);
  return { id: environment.id, project: project.key, slug: environment.slug };
}

/** A queued operation's run and the link to its page. */
export const queued = (env: OperationEnvironment, runId: string) => ({
  runId,
  runUrl: runUrl(env.project, env.slug, runId),
});

/** An operation tool's core, once its environment passed the rule. */
type OperationCore<I extends z.ZodType> = (
  scope: AccessScope,
  env: OperationEnvironment,
  input: z.infer<I>,
  via: WriteVia | undefined
) => Promise<Record<string, unknown>>;

export const lockDeploysSpec = {
  name: "lock_deploys",
  title: "Lock deploys",
  description:
    "Hold deploys of an environment until a time: builds that arrive meanwhile wait and deploy on unlock. Locking an environment you already locked changes its expiry, and its reason when one is given: an omitted reason keeps the current one, an empty one clears it. " +
    AGENT_ENVIRONMENT_RULE,
  input: lockInput,
  idempotent: true,
} as const satisfies ToolSpec<typeof lockInput>;

export const lockDeploysCore: OperationCore<typeof lockInput> = async (
  scope,
  env,
  input,
  via
) => {
  const state = await lockEnvironmentFor(
    scope,
    env.id,
    {
      ...(input.reason !== undefined && { reason: input.reason }),
      ...(input.expiresAt !== undefined && {
        expiresAt: input.expiresAt,
      }),
    },
    via
  );
  return {
    locked: state.lock !== null,
    reason: state.lock?.reason ?? null,
    expiresAt: state.lock?.expiresAt.toISOString() ?? null,
    heldDeploys: state.heldCount,
  };
};

export const unlockDeploysSpec = {
  name: "unlock_deploys",
  title: "Unlock deploys",
  description:
    "Release the deploy lock of an environment; the newest held build of each target is queued. Only whoever set the lock, or the environment's owner, may. No lock: nothing happens. " +
    AGENT_ENVIRONMENT_RULE,
  input: unlockInput,
  idempotent: true,
} as const satisfies ToolSpec<typeof unlockInput>;

export const unlockDeploysCore: OperationCore<typeof unlockInput> = async (
  scope,
  env,
  _input,
  via
) => {
  const result = await unlockEnvironmentFor(scope, env.id, via);
  return { unlocked: true, queuedDeploys: result.queued.length };
};

export const createBackupSpec = {
  name: "create_backup",
  title: "Back up database",
  description:
    "Queue a database backup on an environment. Returns the run to follow with get_run. " +
    AGENT_ENVIRONMENT_RULE,
  input: backupInput,
} as const satisfies ToolSpec<typeof backupInput>;

export const createBackupCore: OperationCore<typeof backupInput> = async (
  scope,
  env,
  input,
  via
) => {
  const { runId } = await createDatabaseBackupFor(
    scope,
    env.id,
    {
      ...(input.database !== undefined && { database: input.database }),
      ...(input.compress !== undefined && { compress: input.compress }),
      ...(input.note !== undefined && { note: input.note }),
    },
    via
  );
  return queued(env, runId);
};

export const setBackupNoteSpec = {
  name: "set_backup_note",
  title: "Set backup note",
  description:
    "Set or clear (empty string) the note of an existing backup file on an environment. " +
    AGENT_ENVIRONMENT_RULE,
  input: backupNoteInput,
  idempotent: true,
} as const satisfies ToolSpec<typeof backupNoteInput>;

export const setBackupNoteCore: OperationCore<typeof backupNoteInput> = async (
  scope,
  env,
  input,
  via
) => {
  await setBackupNoteFor(scope, env.id, input.backup, input.note, via);
  return { backup: input.backup, note: input.note, saved: true };
};

export const createDatabaseSpec = {
  name: "create_database",
  title: "Create database",
  description:
    "Queue the creation of an empty database on an environment's database server. Returns the run to follow with get_run. " +
    AGENT_ENVIRONMENT_RULE,
  input: createDatabaseInput,
} as const satisfies ToolSpec<typeof createDatabaseInput>;

export const createDatabaseCore: OperationCore<
  typeof createDatabaseInput
> = async (scope, env, input, via) => {
  const { runId } = await createDatabaseFor(
    scope,
    env.id,
    { database: input.database },
    via
  );
  return queued(env, runId);
};

export const controlServiceSpec = {
  name: "control_service",
  title: "Control service",
  description:
    "Restart, start or stop the backend, frontend or db service of an environment. Stop takes the service down until someone starts it again, so a stop always waits for the person's approval. Restart is open to QA; start and stop need an engineer (a coded 403 otherwise). Returns the run to follow with get_run. " +
    AGENT_ENVIRONMENT_RULE,
  input: controlServiceInput,
  destructiveHint: true,
} as const satisfies ToolSpec<typeof controlServiceInput>;

export const controlServiceCore: OperationCore<
  typeof controlServiceInput
> = async (scope, env, input, via) => {
  const { runId } = await controlServiceFor(
    scope,
    env.id,
    input.service,
    input.action,
    via
  );
  return queued(env, runId);
};

export const setMockTimeSpec = {
  name: "set_mock_time",
  title: "Set mock time",
  description:
    "Change the mock clock of an environment: travel (needs to, an ISO-8601 date-time), freeze, advance (needs by) or reset to real time. Durations are ISO-8601 and support only D, H, M and S units (e.g. PT90M, P3D); weeks, months and years are refused. An environment without a clock API cannot freeze. Returns the new clock state, or a run for an environment without a clock API. " +
    AGENT_ENVIRONMENT_RULE,
  input: mockTimeInput,
} as const satisfies ToolSpec<typeof mockTimeInput>;

export const setMockTimeCore: OperationCore<typeof mockTimeInput> = async (
  scope,
  env,
  input,
  via
) => {
  const needs = (field: "to" | "by") => {
    const value = input[field];
    if (value === undefined || value === "") {
      throw new ToolRefusal(
        "mockTimeInvalidInput",
        `${input.action} needs ${field}.`,
        { field }
      );
    }
    return value;
  };
  const change =
    input.action === "travel"
      ? { action: "travel" as const, to: needs("to") }
      : input.action === "advance"
        ? { action: "advance" as const, by: needs("by") }
        : { action: input.action };
  const outcome = await setMockTimeFor(scope, env.id, change, via);
  return outcome.mode === "legacy"
    ? {
        mode: "legacy",
        runId: outcome.runId,
        runUrl: runUrl(env.project, env.slug, outcome.runId),
      }
    : { mode: "native", clock: outcome.clock };
};
