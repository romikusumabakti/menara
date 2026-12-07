import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionContext,
  ActionPermission,
  ActionRisk,
  AgentOutputFilter,
  PerInputPermission,
  TargetEnvironment,
} from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import { databaseOf } from "@/lib/backups/metadata";
import { AGENT_ENVIRONMENT_RULE } from "@/lib/mcp/tool-kit";
import {
  createBackupCore,
  createBackupSpec,
  createDatabaseCore,
  createDatabaseSpec,
  environmentTarget,
  type OperationEnvironment,
  queued,
  setBackupNoteCore,
  setBackupNoteSpec,
} from "@/lib/mcp/tools/operations";
import {
  BACKUP_DELETE_MAX,
  backupFilenameSchema,
  databaseNameSchema,
} from "@/lib/validation";
import {
  deleteBackupsFor,
  getBackupListFor,
  restoreDatabaseBackupFor,
} from "@/server/services/backups";
import {
  dropDatabaseFor,
  getDatabaseListFor,
  renameDatabaseFor,
} from "@/server/services/databases";
import {
  adoptPreviousCopyFor,
  deletePreviousCopyFor,
  type PreviousCopyView,
  previousCopyMechanism,
  previousCopyViewFor,
  undoRestoreFor,
} from "@/server/services/previous-copies";
import { byProjectAndSlug, operationAction } from "./operation";
import {
  definedParams,
  environmentKindOf,
  refusingCoded,
  toolRefused,
  writeViaOf,
} from "./shared";

// The Databases page as actions: listing databases, backups and previous
// copies, and every change the page makes, on the cores its routes call (the
// `…For(scope)` variants: same permission, confinement and activity row,
// plus the agent's via). The agent environment rule applies to all of them;
// the approval rule asks before what cannot be taken back (spec Goal 1 a):
// a drop, a restore over a database, deleting backups or a previous copy,
// and undoing a restore. Backups, notes, new databases, renames, a restore
// into a new database and adopting a found copy run without a click on
// dev/qa/sandbox. Every summary names the database and the environment.

type Where = { project: string; environment: string };

const whereOf = (input: Where): Where => ({
  project: input.project,
  environment: input.environment,
});

const statement = (
  verb: "backup" | "restore" | "drop" | "rename"
): ActionPermission => ({ project: { database: [verb] } });

const target = (where: Where, database?: string) =>
  database
    ? `${where.project}/${where.environment} · ${database}`
    : `${where.project}/${where.environment}`;

/** The environment the call acts on (Ruling 11), else the input's. */
async function environmentOfCall(
  scope: AccessScope,
  where: Where,
  ctx: ActionContext
): Promise<OperationEnvironment> {
  if (!ctx.environment) {
    return refusingCoded(() => byProjectAndSlug(scope, where));
  }
  return {
    id: ctx.environment.id,
    project: where.project.trim().toUpperCase(),
    slug: where.environment.trim().toLowerCase(),
  };
}

type Spec<I extends z.ZodType<Where>, O> = {
  id: `${string}.${string}`;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  permission: ActionPermission | PerInputPermission<z.infer<I>>;
  risk: ActionRisk | ((input: z.infer<I>) => ActionRisk);
  idempotent?: boolean;
  outputFilter?: AgentOutputFilter;
  /** What the target carries besides its id and kind (`copyMechanism`). */
  targetDetails?: (
    environmentId: string,
    input: z.infer<I>
  ) => Promise<Partial<TargetEnvironment>>;
  /** The database the call is about (named in the summary's target). */
  database?: (input: z.infer<I>) => string | undefined;
  /** Display params besides project, environment and database. */
  params?: (input: z.infer<I>) => Record<string, string | number | undefined>;
  run(
    scope: AccessScope,
    env: OperationEnvironment,
    input: z.infer<I>,
    via: WriteVia | undefined
  ): Promise<O>;
};

function databaseAction<I extends z.ZodType<Where>, O>(
  spec: Spec<I, O>
): AnyActionDefinition {
  type In = z.infer<I>;
  return defineAction({
    id: spec.id,
    area: "databases",
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: spec.input,
    permission: spec.permission,
    strong: false,
    environment: "agentRule",
    risk: spec.risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    ...(spec.idempotent && { idempotent: true }),
    ...(spec.outputFilter && { outputFilter: spec.outputFilter }),
    environmentOf: async (input: In, scope: AccessScope) => {
      const env = await refusingCoded(() => byProjectAndSlug(scope, input));
      return {
        id: env.id,
        kind: await environmentKindOf(env.id),
        ...(await spec.targetDetails?.(env.id, input)),
      };
    },
    summary: (input: In) => {
      const database = spec.database?.(input);
      return {
        titleKey: `actions.${spec.id}`,
        params: definedParams({
          project: input.project,
          environment: input.environment,
          database,
          ...spec.params?.(input),
        }),
        target: target(input, database),
        environment: input.environment,
      };
    },
    run: (scope: AccessScope, input: In, ctx: ActionContext) =>
      refusingCoded(async () =>
        spec.run(
          scope,
          await environmentOfCall(scope, input, ctx),
          input,
          writeViaOf(ctx)
        )
      ),
  });
}

// --- inputs -------------------------------------------------------------------

const where = z.object(environmentTarget);
// A configured database may predate the identifier rule: bounded here, the
// core validates (as the Databases routes do).
const existingDatabase = z.string().trim().min(1).max(255);
const ofDatabase = z.object({
  ...environmentTarget,
  database: existingDatabase.describe(
    "Database name, as list_databases returns it"
  ),
});
const optionalDatabase = z.object({
  ...environmentTarget,
  database: existingDatabase
    .optional()
    .describe("Database name; default: every database that has one"),
});
const dropInput = z.object({
  ...environmentTarget,
  database: databaseNameSchema.describe(
    "Database to drop; never the environment's configured one"
  ),
});
const renameInput = z.object({
  ...environmentTarget,
  from: databaseNameSchema.describe(
    "Database to rename; never the environment's configured one"
  ),
  to: databaseNameSchema.describe("Its new name"),
});
const restoreInput = z.object({
  ...environmentTarget,
  backup: backupFilenameSchema.describe(
    "Backup file name, as list_backups returns it"
  ),
  database: existingDatabase.describe(
    "Database to restore into, as list_databases names it; its contents are replaced unless newDatabase"
  ),
  newDatabase: z
    .boolean()
    .optional()
    .describe(
      "Create `database` from the backup instead: refused when it exists or still has a previous version, also when it appears before the run starts (restoreTargetExists, previousCopyExists); replaces nothing"
    ),
  restartBackend: z
    .boolean()
    .optional()
    .describe(
      "Restart the backend afterwards (restoring the configured database)"
    ),
  source: z
    .object(environmentTarget)
    .optional()
    .describe(
      "Read the backup from another environment on the same database engine (another project sharing this database server); default this one"
    ),
});
const deleteBackupsInput = z.object({
  ...environmentTarget,
  backups: z
    .array(backupFilenameSchema)
    .min(1)
    .max(BACKUP_DELETE_MAX)
    .describe(
      `Backup file names, as list_backups returns them (at most ${BACKUP_DELETE_MAX})`
    ),
});

const APPROVAL = "It waits for the person's approval (it cannot be undone).";
const runOf = (env: OperationEnvironment) => (r: { runId: string }) =>
  queued(env, r.runId);

/** A listing's failure (unreachable server, …) as the agent's guidance. */
function listed<T>(
  tool: string,
  result: { success: true; data: T } | { success: false; error: string }
): T {
  if (!result.success) throw toolRefused(tool, result.error);
  return result.data;
}

async function previousCopies(
  scope: AccessScope,
  env: OperationEnvironment,
  database: string | undefined
): Promise<PreviousCopyView[]> {
  let names: string[];
  if (database) {
    names = [database];
  } else {
    const list = await getDatabaseListFor(scope, env.id);
    if (!list.success) throw toolRefused("list_previous_copies", list.error);
    names = [
      ...list.data
        .filter((d) => d.hasPreviousCopy || d.hasUnrecordedPreviousCopy)
        .map((d) => d.name),
      ...list.orphanedCopies.map((c) => c.database),
    ];
  }
  const views: PreviousCopyView[] = [];
  for (const name of names) {
    const view = await previousCopyViewFor(scope, env.id, name);
    if (view) views.push(view);
  }
  return views;
}

export const DATABASE_ACTIONS: AnyActionDefinition[] = [
  // --- the tools agents had before this area (names and inputs kept) ----
  operationAction({
    id: "backup.create",
    area: "databases",
    spec: createBackupSpec,
    resolve: byProjectAndSlug,
    core: createBackupCore,
    where: whereOf,
    params: (input) => ({ database: input.database }),
  }),
  operationAction({
    id: "backupNote.set",
    area: "databases",
    spec: setBackupNoteSpec,
    resolve: byProjectAndSlug,
    core: setBackupNoteCore,
    where: whereOf,
    params: (input) => ({
      database: databaseOf(input.backup) || undefined,
      backup: input.backup,
    }),
  }),
  operationAction({
    id: "database.create",
    area: "databases",
    spec: createDatabaseSpec,
    resolve: byProjectAndSlug,
    core: createDatabaseCore,
    where: whereOf,
    params: (input) => ({ database: input.database }),
  }),

  // --- reads ----------------------------------------------------------------
  databaseAction({
    id: "databases.list",
    mcpName: "list_databases",
    mcpTitle: "List databases",
    description:
      "List the databases on an environment's database server that the user may act on: name, size in bytes, whether it is the environment's configured database (isDefault), whether a restore kept a previous version of it (hasPreviousCopy) or an unrecorded one is on the server (hasUnrecordedPreviousCopy), and the previous versions of dropped databases (orphanedCopies).",
    input: where,
    permission: { project: { project: ["read"] } },
    risk: "read",
    idempotent: true,
    run: async (scope, env) => {
      const result = await getDatabaseListFor(scope, env.id);
      if (!result.success) throw toolRefused("list_databases", result.error);
      return { databases: result.data, orphanedCopies: result.orphanedCopies };
    },
  }),
  databaseAction({
    id: "databases.listBackups",
    mcpName: "list_backups",
    mcpTitle: "List backups",
    description:
      "List the backup files of an environment (newest first): file name, size in bytes, modification time, the note kept with it and who made it. Previous versions a restore kept are listed by list_previous_copies, not here.",
    input: where,
    permission: {
      variants: [statement("backup"), statement("restore")],
      of: () => statement("backup"),
    },
    risk: "read",
    idempotent: true,
    outputFilter: { secretLines: ["note"] },
    run: async (scope, env) => ({
      backups: listed(
        "list_backups",
        await getBackupListFor(scope, env.id)
      ).map((b) => ({
        name: b.name,
        size: b.size,
        modifiedAt: b.modifiedAt,
        note: b.note,
        createdBy: b.createdBy?.name ?? null,
      })),
    }),
  }),
  databaseAction({
    id: "databases.listPreviousCopies",
    mcpName: "list_previous_copies",
    mcpTitle: "List previous versions",
    description:
      "The previous version a restore kept of a database (see docs: one per database), checked on the server: when it was made, its size, the backup restored over it, who restored, whether the database itself still exists (liveExists), whether it is an unrecorded copy to adopt (adoptable), and state (needsReview: a swap stopped half way). Without a database, every database that has one.",
    input: optionalDatabase,
    permission: {
      variants: [statement("restore"), statement("backup"), statement("drop")],
      of: () => statement("backup"),
    },
    risk: "read",
    idempotent: true,
    database: (input) => input.database,
    run: async (scope, env, input) => ({
      previousCopies: await previousCopies(scope, env, input.database),
    }),
  }),

  // --- changes --------------------------------------------------------------
  databaseAction({
    id: "databases.drop",
    mcpName: "drop_database",
    mcpTitle: "Drop database",
    description: `Queue dropping a database of an environment (never its configured one); a previous version a restore kept of it stays. Returns the run to follow with get_run. ${APPROVAL} ${AGENT_ENVIRONMENT_RULE}`,
    input: dropInput,
    permission: statement("drop"),
    risk: "destructive",
    database: (input) => input.database,
    run: async (scope, env, input, via) =>
      runOf(env)(
        await dropDatabaseFor(scope, env.id, { database: input.database }, via)
      ),
  }),
  databaseAction({
    id: "databases.rename",
    mcpName: "rename_database",
    mcpTitle: "Rename database",
    description: `Queue renaming a database of an environment (never its configured one); its previous version follows. Returns the run to follow with get_run. ${AGENT_ENVIRONMENT_RULE}`,
    input: renameInput,
    permission: statement("rename"),
    risk: "write",
    database: (input) => input.from,
    params: (input) => ({ to: input.to }),
    run: async (scope, env, input, via) =>
      runOf(env)(
        await renameDatabaseFor(
          scope,
          env.id,
          { from: input.from, to: input.to },
          via
        )
      ),
  }),
  databaseAction({
    id: "databases.restore",
    mcpName: "restore_database",
    mcpTitle: "Restore database",
    description: `Queue restoring a backup into a database of an environment. Over an existing database the restore replaces its contents (the replaced version is kept as its previous version, see undo_restore) and waits for the person's approval; with newDatabase it creates the database instead and runs at once. Returns the run to follow with get_run. ${AGENT_ENVIRONMENT_RULE}`,
    input: restoreInput,
    permission: statement("restore"),
    risk: (input) => (input.newDatabase ? "write" : "destructive"),
    database: (input) => input.database,
    params: (input) => ({
      backup: input.backup,
      newDatabase: input.newDatabase ? "true" : undefined,
      restartBackend: input.restartBackend ? "true" : undefined,
      source: input.source ? target(input.source) : undefined,
    }),
    run: async (scope, env, input, via) => {
      const source = input.source
        ? await byProjectAndSlug(scope, input.source)
        : undefined;
      return runOf(env)(
        await restoreDatabaseBackupFor(
          scope,
          env.id,
          {
            filename: input.backup,
            database: input.database,
            ...(input.newDatabase && { newDatabase: true }),
            ...(input.restartBackend && { restartBackend: true }),
            ...(source && { sourceEnvironmentId: source.id }),
          },
          via
        )
      );
    },
  }),
  databaseAction({
    id: "backups.delete",
    mcpName: "delete_backups",
    mcpTitle: "Delete backups",
    description: `Delete backup files of an environment. Every file must be in the backup folder and not in use by a running restore or backup; otherwise nothing is deleted. Returns the files deleted and those still there (failed). ${APPROVAL} ${AGENT_ENVIRONMENT_RULE}`,
    input: deleteBackupsInput,
    permission: statement("backup"),
    risk: "destructive",
    database: (input) =>
      [...new Set(input.backups.map(databaseOf).filter(Boolean))].join(", ") ||
      undefined,
    params: (input) => ({
      backups: input.backups.join(", "),
      count: input.backups.length,
    }),
    run: (scope, env, input, via) =>
      deleteBackupsFor(scope, env.id, input.backups, via),
  }),
  databaseAction({
    id: "previousCopies.undo",
    mcpName: "undo_restore",
    mcpTitle: "Undo restore",
    description: `Undo the last restore of a database: its previous version becomes the database again and the version it replaces becomes the previous version (so an undo can be undone). A dropped database comes back from its previous version. Returns the run to follow with get_run. It waits for the person's approval. ${AGENT_ENVIRONMENT_RULE}`,
    input: ofDatabase,
    permission: statement("restore"),
    risk: "destructive",
    database: (input) => input.database,
    run: async (scope, env, input, via) =>
      runOf(env)(await undoRestoreFor(scope, env.id, input.database, via)),
  }),
  databaseAction({
    id: "previousCopies.adopt",
    mcpName: "adopt_previous_copy",
    mcpTitle: "Keep as previous version",
    description: `Record a previous version Menara found on the server but has no record of (adoptable in list_previous_copies), so undo_restore and delete_previous_copy work on it and the next restore replaces it. Only for engines that keep the copy as a database (dedicated PostgreSQL, SQL Server). ${AGENT_ENVIRONMENT_RULE}`,
    input: ofDatabase,
    permission: statement("drop"),
    risk: "write",
    database: (input) => input.database,
    run: (scope, env, input, via) =>
      adoptPreviousCopyFor(scope, env.id, input.database, via),
  }),
  databaseAction({
    id: "previousCopies.delete",
    mcpName: "delete_previous_copy",
    mcpTitle: "Delete previous version",
    description: `Delete the previous version a restore kept of a database; undo_restore is no longer possible. A copy kept as a database needs database:drop, a safety-dump file database:backup. Returns the run to follow with get_run, or runId null when nothing had to run. ${APPROVAL} ${AGENT_ENVIRONMENT_RULE}`,
    input: ofDatabase,
    // The statement depends on the copy's kind, read with the target before
    // any approval is asked for (unknown: the stricter one).
    permission: {
      variants: [statement("drop"), statement("backup")],
      of: (_input, env) =>
        statement(env?.copyMechanism === "dump" ? "backup" : "drop"),
    },
    targetDetails: async (environmentId, input) => ({
      copyMechanism: await previousCopyMechanism(environmentId, input.database),
    }),
    risk: "destructive",
    database: (input) => input.database,
    run: async (scope, env, input, via) => {
      const { runId } = await deletePreviousCopyFor(
        scope,
        env.id,
        input.database,
        via
      );
      return runId ? queued(env, runId) : { runId: null };
    },
  }),
];
