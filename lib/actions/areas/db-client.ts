import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import { targetNotFound } from "@/lib/actions/errors";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionContext,
  ActionDefinition,
  ActionRisk,
  AgentOutputFilter,
  TargetEnvironment,
} from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import { redactSecretLines } from "@/lib/assistant/secret-filter";
import { planRun } from "@/lib/db-client/access";
import type { StatementKind } from "@/lib/db-client/classify";
import type { GridEdit } from "@/lib/db-client/edits";
import { AGENT_CELL_LIMIT, AGENT_PAGE_ROWS } from "@/lib/db-client/limits";
import {
  MAX_FILTER_VALUE,
  MAX_TABLE_FILTERS,
  TABLE_FILTER_OPS,
  type TableReadRequest,
} from "@/lib/db-client/table-read";
import { toWireRows } from "@/lib/db-client/wire";
import { resolveOperationEnvironment } from "@/lib/mcp/tools/operations";
import type { DatabaseType } from "@/lib/services";
import { uuidSchema } from "@/lib/validation";
import { verifiedApproval } from "@/server/services/database-actor";
import {
  applyEditsFor,
  cancelQueryFor,
  commitFor,
  DB_CLIENT_ACTIONS,
  dbClientAccessFor,
  dbClientTargetFor,
  fetchMoreFor,
  listObjectsFor,
  MAX_EDITS,
  MAX_SCRIPT_LENGTH,
  readTableFor,
  rollbackFor,
  runQueryFor,
} from "@/server/services/db-client";
import {
  createSavedQueryFor,
  deleteSavedQueryFor,
  listHistoryFor,
  listSavedQueriesFor,
  SAVED_QUERY_NAME_LIMIT,
  SAVED_QUERY_TEXT_LIMIT,
  savedQueryProjectIdOf,
  updateSavedQueryFor,
} from "@/server/services/db-client-queries";
import { definedParams, refusingCoded, viewerRef, writeViaOf } from "./shared";

// The DB client for agents (spec Goal 5b, batch 12a Ruling 3): the same
// cores, gates and logins as the Data and SQL tabs, in a session of the
// agent's own (keyed by the MCP client or the Assistant conversation, never
// the person's UI session). The DB client's own level rule decides
// (`environment: "dbClient"`, lib/actions/approval-rule): full/data/read
// per role and kind, the login is the barrier; the typed confirm becomes
// the approval, and a consumed approval is the confirm (confirmDatabase =
// the database).
//
// - query_database reads only (scope database:read), enforced by the
//   engine (Ruling 24): a READ ONLY transaction on Postgres and MySQL, the
//   read-only login on SQL Server; a statement the classifier sees as a
//   change is refused first (dbClientWriteNeedsExecute);
// - execute_sql runs any statement (scope databases:write): it asks for
//   an approval when the classifier finds a destructive statement, for
//   every non-read script under the admin elevation, and on demo; never
//   when the call runs on the read-only login (the engine refuses writes);
// - grid edits and commit ask only under the elevation or on demo;
//   rollback (a cleanup of the agent's own session) never asks.
// Results come back in agent bounds (Ruling 22): 100 rows a page, cells
// cut at 32 KiB.
//
// list_tables and query_database keep their names (they read through the
// Assistant's read-only path before). Results are not masked; result rows
// pass the secret-line filter (spec Goal 4).

/**
 * The refusals of the DB client cores, by code (each is an `actionErrors`
 * key): the environment's name, the login and access gates, the session,
 * the statements and the saved queries.
 */
export const REFUSALS: readonly string[] = [
  "invalidInput",
  "unknownProject",
  "unknownEnvironment",
  "dbClientAuthFailed",
  "dbClientBindingPasswordMissing",
  "dbClientBusy",
  "dbClientCancelled",
  "dbClientConfirmRequired",
  "dbClientConnectionLost",
  "dbClientCursorExpired",
  "dbClientDatabaseChanged",
  "dbClientDatabaseNotAllowed",
  "dbClientDataLoginMissing",
  "dbClientDisabled",
  "dbClientForwardingDisabled",
  "dbClientInvalidEdit",
  "dbClientInvalidRead",
  "dbClientLoginMissing",
  "dbClientNoDatabase",
  "dbClientNoPrimaryKey",
  "dbClientNoTransaction",
  "dbClientPermissionDenied",
  "dbClientReadOnlyAccess",
  "dbClientReadOnlyLoginMissing",
  "dbClientRequestTooLarge",
  "dbClientSavedQueryInvalid",
  "dbClientSavedQueryLimit",
  "dbClientSavedQueryReadOnly",
  "dbClientScriptTooLarge",
  "dbClientStatementFailed",
  "dbClientStatementTimeout",
  "dbClientTimeout",
  "dbClientTls",
  "dbClientTooManySessions",
  "dbClientTransactionAborted",
  "dbClientTransactionOpen",
  "dbClientUnavailable",
  "dbClientUnreachable",
  "dbClientUnsupportedRuntime",
  "dbClientWriteNeedsExecute",
];

type DbClientActionId = keyof typeof DB_CLIENT_ACTIONS;

const environmentArg = z
  .string()
  .min(1)
  .max(300)
  .describe(
    'Environment as "PROJECTKEY/slug" (from list_environments, e.g. "ACME/uat") or its id.'
  );
const databaseArg = z
  .string()
  .min(1)
  .max(256)
  .optional()
  .describe(
    "Database name; default: the environment's configured database (get_db_client_access names it)."
  );
const target = { environment: environmentArg, database: databaseArg };
const sqlArg = z
  .string()
  .min(1)
  .max(MAX_SCRIPT_LENGTH)
  .describe(
    "SQL in the database's dialect (PostgreSQL, T-SQL or MySQL); several statements run in order and stop at the first failure (SQL Server: batches split on GO)."
  );

/** Result rows may hold secrets in text cells (spec Goal 4); never masked. */
const ROW_TEXT: AgentOutputFilter = { secretLines: ["rows"] };

const ENGINES: readonly DatabaseType[] = ["postgres", "mssql", "mysql"];
const RANK: Record<StatementKind, number> = {
  read: 0,
  write: 1,
  destructive: 2,
};

/**
 * The script's highest statement kind in the engine's dialect; without an
 * engine (no target resolved yet) in any dialect, erring towards asking.
 * The core classifies again with the session's access (planRun) and takes
 * the approval as the typed confirm.
 */
export function scriptRisk(
  script: string,
  engine?: DatabaseType | null
): ActionRisk {
  let highest: StatementKind = "read";
  for (const dialect of engine ? [engine] : ENGINES) {
    for (const statement of planRun(dialect, script, {
      login: "full",
      elevated: false,
    }).statements) {
      if (RANK[statement.kind] > RANK[highest]) highest = statement.kind;
    }
  }
  return highest;
}

/** The id of the environment an input names ("KEY/slug", an old slug, or an id). */
async function environmentIdOfRef(
  scope: AccessScope,
  ref: string
): Promise<string | null> {
  const needle = ref.trim();
  if (uuidSchema.safeParse(needle).success) return needle;
  const slash = needle.indexOf("/");
  if (slash < 0) return null;
  const resolved = await refusingCoded(() =>
    resolveOperationEnvironment(viewerRef(scope), {
      project: needle.slice(0, slash),
      environment: needle.slice(slash + 1),
    })
  );
  return resolved.id;
}

/**
 * The environment an input names, among those the person sees, with its
 * database engine and the login the call would run on (the approval rule
 * reads both); null when none.
 */
async function environmentOfRef(
  scope: AccessScope,
  ref: string,
  readsOnly: boolean
): Promise<TargetEnvironment | null> {
  const id = await environmentIdOfRef(scope, ref);
  const target = id ? await dbClientTargetFor(scope, id, { readsOnly }) : null;
  if (!target) return null;
  return {
    id: target.id,
    kind: target.kind,
    engine: target.engine,
    dbLogin: target.login,
  };
}

/**
 * The environment the call acts on: the one the runner checked (Ruling 11),
 * else the input's.
 */
async function environmentIdOf(
  scope: AccessScope,
  input: { environment: string },
  ctx: ActionContext
): Promise<string> {
  const id =
    ctx.environment?.id ??
    (await environmentOfRef(scope, input.environment, false))?.id;
  if (!id) throw targetNotFound();
  return id;
}

/**
 * The typed confirm the UI asks for, given by the approval the call
 * consumed: only when the store confirms that proof for this call
 * (server/services/database-actor verifiedApproval, as every core checks
 * it), never on an approval id alone.
 */
async function approvedConfirm(
  scope: AccessScope,
  ctx: ActionContext,
  database: string
): Promise<{ confirmDatabase?: string }> {
  const approval = await verifiedApproval(scope, writeViaOf(ctx));
  return approval ? { confirmDatabase: database } : {};
}

/** The call's target: its environment and database (default: configured). */
async function targetOf(
  scope: AccessScope,
  input: { environment: string; database?: string },
  ctx: ActionContext
): Promise<{ environmentId: string; database: string }> {
  const environmentId = await environmentIdOf(scope, input, ctx);
  const database =
    input.database ??
    (await dbClientAccessFor(scope, environmentId, { via: writeViaOf(ctx) }))
      .database;
  return { environmentId, database };
}

/**
 * The SQL as the approval page shows it (Ruling 23): exactly what will run,
 * as the typed confirm showed it, only lines holding a credential redacted.
 * The page and the chat card are the person's own; the activity rows keep
 * the statements redacted of literals in the engine's dialect.
 */
const sqlForApproval = (script: string): string =>
  redactSecretLines(script).text;

type Spec<S extends z.ZodRawShape, O> = {
  id: DbClientActionId;
  mcpName: string;
  mcpTitle: string;
  description: string;
  shape: S;
  risk?:
    | ActionRisk
    | ((
        input: z.infer<z.ZodObject<S>>,
        env?: Pick<TargetEnvironment, "engine">
      ) => ActionRisk);
  idempotent?: boolean;
  /** Runs reads only: the target is resolved for a read-only session. */
  readsOnly?: boolean;
  outputFilter?: AgentOutputFilter;
  params?: (
    input: z.infer<z.ZodObject<S>>
  ) => Record<string, string | number | undefined>;
  run(
    scope: AccessScope,
    input: z.infer<z.ZodObject<S>>,
    ctx: ActionContext
  ): Promise<O>;
};

const RISK_OF_CHANGES = { never: "read", always: "write" } as const;

function dbClientAction<S extends z.ZodRawShape, O>(
  spec: Spec<S, O>
): AnyActionDefinition {
  const { permission, changes } = DB_CLIENT_ACTIONS[spec.id];
  const risk =
    spec.risk ??
    (changes === "byStatement" ? undefined : RISK_OF_CHANGES[changes]);
  if (!risk) throw new Error(`${spec.id} decides its risk per statement`);
  type I = z.infer<z.ZodObject<S>>;
  return defineAction({
    id: spec.id,
    area: "dbClient",
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: z.strictObject(spec.shape),
    permission: { project: permission },
    strong: false,
    environment: "dbClient",
    risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    ...(spec.idempotent && { idempotent: true }),
    ...(spec.outputFilter && { outputFilter: spec.outputFilter }),
    environmentOf: (input: I, scope: AccessScope) =>
      environmentOfRef(
        scope,
        (input as { environment: string }).environment,
        spec.readsOnly ?? false
      ),
    summary: (input: I) => {
      const { environment, database } = input as {
        environment: string;
        database?: string;
      };
      return {
        titleKey: `actions.${spec.id}`,
        params: definedParams({
          environment,
          database,
          ...spec.params?.(input),
        }),
        target: database ? `${environment} · ${database}` : environment,
      };
    },
    run: spec.run as (
      scope: AccessScope,
      input: I,
      ctx: ActionContext
    ) => Promise<O>,
  });
}

/** A run's result rows as JSON-safe cells (bytes as hex, bigints as text). */
function wireRun(run: Awaited<ReturnType<typeof runQueryFor>>) {
  return {
    ...run,
    results: run.results.map((result) =>
      "error" in result ? result : { ...result, rows: toWireRows(result.rows) }
    ),
  };
}

const keyCell = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.object({ bytes: z.string() }),
]);

const gridEdit = z.object({
  table: z.object({ schema: z.string().max(256), name: z.string().max(256) }),
  op: z.enum(["update", "insert", "delete"]),
  key: z
    .record(z.string().max(256), z.unknown())
    .optional()
    .describe("The row's whole primary key, column → value (update, delete)."),
  values: z
    .record(z.string().max(256), z.unknown())
    .optional()
    .describe("Column → new value (update, insert)."),
});

/** The edits an approval lists; the rest it counts (moreEdits). */
const SHOWN_EDITS = 50;
/** Code points of one shown value before it is cut ("…"). */
const SHOWN_VALUE_CHARS = 200;

const shownValue = (value: unknown): string => {
  const text = JSON.stringify(value) ?? "null";
  const chars = Array.from(text);
  return chars.length > SHOWN_VALUE_CHARS
    ? `${chars.slice(0, SHOWN_VALUE_CHARS - 1).join("")}…`
    : text;
};

/**
 * The table edits as an approval shows them: per edit a line with its op,
 * table and primary key, then one line per new value, every line through
 * the secret-line filter (a credential-looking value hides its line only).
 * The first SHOWN_EDITS edits; moreEdits counts the rest.
 */
function editsForApproval(edits: readonly GridEdit[]) {
  const lines = edits
    .slice(0, SHOWN_EDITS)
    .flatMap((edit) => [
      [
        edit.op,
        `${edit.table.schema}.${edit.table.name}`,
        ...(edit.key ? [shownValue(edit.key)] : []),
      ].join(" "),
      ...Object.entries(edit.values ?? {}).map(
        ([column, value]) => `  ${column} = ${shownValue(value)}`
      ),
    ]);
  return {
    edits: edits.length,
    changes: redactSecretLines(lines.join("\n")).text,
    moreEdits:
      edits.length > SHOWN_EDITS ? edits.length - SHOWN_EDITS : undefined,
  };
}

const RESULT_BOUNDS = `Each result returns its first ${AGENT_PAGE_ROWS} rows (cells cut at ${AGENT_CELL_LIMIT / 1024} KiB, marked in truncatedCells); fetch_more_rows reads further rows by cursorId.`;

const READ_SESSION_NOTE =
  "Runs in your own DB client session for this database (not the user's), with the user's DB client access: full, data (rows only) or read, by their role and the environment's kind; the database login refuses what that access may not do.";

export const DB_CLIENT_AGENT_ACTIONS: AnyActionDefinition[] = [
  dbClientAction({
    id: "dbClient.access",
    mcpName: "get_db_client_access",
    mcpTitle: "Get DB client access",
    description:
      "Read the user's DB client access to an environment's database: the level (full, data or read), whether non-read statements need an approval (elevated), the engine and the configured database name.",
    shape: { environment: environmentArg },
    run: async (scope, input, ctx) => {
      const environmentId = await environmentIdOf(scope, input, ctx);
      return dbClientAccessFor(scope, environmentId, { via: writeViaOf(ctx) });
    },
  }),
  dbClientAction({
    id: "dbClient.listObjects",
    mcpName: "list_tables",
    mcpTitle: "List tables",
    description: `List the schemas, tables and views of an environment's database with their columns, types and primary keys. ${READ_SESSION_NOTE}`,
    shape: target,
    run: async (scope, input, ctx) => {
      const { environmentId, database } = await targetOf(scope, input, ctx);
      const catalog = await listObjectsFor(scope, environmentId, database, {
        via: writeViaOf(ctx),
      });
      return { database, ...catalog };
    },
  }),
  dbClientAction({
    id: "dbClient.query",
    mcpName: "query_database",
    mcpTitle: "Query database",
    description: `Run read-only SQL (SELECT, SHOW, EXPLAIN …) on an environment's database. The database enforces it: the run is one read-only transaction (SQL Server: on the read-only login), refused while your session has a transaction open; a statement the classifier sees as a change is refused up front (use execute_sql). ${RESULT_BOUNDS} ${READ_SESSION_NOTE}`,
    shape: { ...target, sql: sqlArg },
    readsOnly: true,
    outputFilter: ROW_TEXT,
    run: async (scope, input, ctx) => {
      const { environmentId, database } = await targetOf(scope, input, ctx);
      return wireRun(
        await runQueryFor(scope, environmentId, database, input.sql, {
          readsOnly: true,
          via: writeViaOf(ctx),
        })
      );
    },
  }),
  dbClientAction({
    id: "dbClient.execute",
    mcpName: "execute_sql",
    mcpTitle: "Execute SQL",
    description: `Run any SQL on an environment's database: writes, schema changes, transactions (BEGIN … COMMIT stays open across calls until you end it, or 5 minutes idle). Destructive statements (DROP, TRUNCATE, ALTER, UPDATE or DELETE without WHERE, …) wait for the user's approval, every non-read statement does on demo and on release/prod for admins; read-only access runs nothing that writes. ${RESULT_BOUNDS} ${READ_SESSION_NOTE}`,
    shape: { ...target, sql: sqlArg },
    risk: (input, env) => scriptRisk(input.sql, env?.engine),
    outputFilter: ROW_TEXT,
    params: (input) => ({ sql: sqlForApproval(input.sql) }),
    run: async (scope, input, ctx) => {
      const { environmentId, database } = await targetOf(scope, input, ctx);
      return wireRun(
        await runQueryFor(scope, environmentId, database, input.sql, {
          ...(await approvedConfirm(scope, ctx, database)),
          via: writeViaOf(ctx),
        })
      );
    },
  }),
  dbClientAction({
    id: "dbClient.readTable",
    mcpName: "read_table",
    mcpTitle: "Read table",
    description: `Read one page (up to ${AGENT_PAGE_ROWS} rows, the default) of a table or view, with optional sort and filters (ops: ${TABLE_FILTER_OPS.join(", ")}). Pass the returned "next" as "after" for the following page. ${READ_SESSION_NOTE}`,
    shape: {
      ...target,
      schema: z.string().max(256),
      table: z.string().max(256),
      limit: z.number().int().min(1).max(AGENT_PAGE_ROWS).optional(),
      after: z
        .union([
          z.object({ key: z.array(keyCell).max(256) }),
          z.object({ offset: z.number().int() }),
        ])
        .optional(),
      sort: z
        .array(
          z.object({
            column: z.string().max(256),
            dir: z.enum(["asc", "desc"]),
          })
        )
        .max(256)
        .optional(),
      filters: z
        .array(
          z.object({
            column: z.string().max(256),
            op: z.enum(TABLE_FILTER_OPS),
            value: z.string().max(MAX_FILTER_VALUE).optional(),
          })
        )
        .max(MAX_TABLE_FILTERS)
        .optional(),
    },
    outputFilter: ROW_TEXT,
    run: async (scope, input, ctx) => {
      const { environment: _e, database: _d, ...request } = input;
      const { environmentId, database } = await targetOf(scope, input, ctx);
      const page = await readTableFor(
        scope,
        environmentId,
        database,
        {
          ...request,
          limit: request.limit ?? AGENT_PAGE_ROWS,
        } as TableReadRequest,
        { via: writeViaOf(ctx) }
      );
      return { ...page, rows: toWireRows(page.rows) };
    },
  }),
  dbClientAction({
    id: "dbClient.fetchMore",
    mcpName: "fetch_more_rows",
    mcpTitle: "Fetch more rows",
    description: `Read the next ${AGENT_PAGE_ROWS} rows of an earlier query_database or execute_sql result by its cursorId (gone after the next run in the session).`,
    shape: { ...target, cursorId: uuidSchema },
    outputFilter: ROW_TEXT,
    run: async (scope, input, ctx) => {
      const { environmentId, database } = await targetOf(scope, input, ctx);
      const page = await fetchMoreFor(
        scope,
        environmentId,
        database,
        input.cursorId,
        { via: writeViaOf(ctx) }
      );
      return { ...page, rows: toWireRows(page.rows) };
    },
  }),
  dbClientAction({
    id: "dbClient.applyEdits",
    mcpName: "apply_table_edits",
    mcpTitle: "Apply table edits",
    description: `Update, insert or delete rows of tables with a primary key (rows addressed by their whole key, values as parameters), at most ${MAX_EDITS} per call, in an open transaction: end it with commit_transaction or rollback_transaction (rolled back after 5 minutes idle). A failing edit rolls the whole transaction back. ${READ_SESSION_NOTE}`,
    shape: { ...target, edits: z.array(gridEdit).min(1).max(MAX_EDITS) },
    params: (input) => editsForApproval(input.edits as GridEdit[]),
    run: async (scope, input, ctx) => {
      const { environmentId, database } = await targetOf(scope, input, ctx);
      return applyEditsFor(
        scope,
        environmentId,
        database,
        input.edits as GridEdit[],
        {
          ...(await approvedConfirm(scope, ctx, database)),
          via: writeViaOf(ctx),
        }
      );
    },
  }),
  dbClientAction({
    id: "dbClient.commit",
    mcpName: "commit_transaction",
    mcpTitle: "Commit transaction",
    description:
      "Commit the transaction open in your DB client session for this database (apply_table_edits, or a BEGIN run with execute_sql).",
    shape: target,
    run: async (scope, input, ctx) => {
      const { environmentId, database } = await targetOf(scope, input, ctx);
      return commitFor(scope, environmentId, database, {
        via: writeViaOf(ctx),
      });
    },
  }),
  dbClientAction({
    id: "dbClient.rollback",
    mcpName: "rollback_transaction",
    mcpTitle: "Roll back transaction",
    description:
      "Roll back the transaction open in your DB client session for this database.",
    shape: target,
    run: async (scope, input, ctx) => {
      const { environmentId, database } = await targetOf(scope, input, ctx);
      return rollbackFor(scope, environmentId, database, {
        via: writeViaOf(ctx),
      });
    },
  }),
  dbClientAction({
    id: "dbClient.cancel",
    mcpName: "cancel_query",
    mcpTitle: "Cancel query",
    description:
      "Cancel the statement running in your DB client session for this database, if any.",
    shape: target,
    idempotent: true,
    run: async (scope, input, ctx) => {
      const { environmentId, database } = await targetOf(scope, input, ctx);
      return cancelQueryFor(scope, environmentId, database, {
        via: writeViaOf(ctx),
      });
    },
  }),
];

// --- The person's editor data: run history and saved queries --------------------
//
// What the SQL tab keeps for the person (server/services/db-client-queries):
// their own run history on a database and the saved queries of a project
// (their own and the shared ones). Nothing here touches a database, so no
// environment rule or DB client level rule applies (`environment: "none"`):
// the permission is the UI's project database:query, and the scope is
// database:read (lib/mcp/tool-access). Saved SQL and history pass the
// secret-line filter. Agents' own runs are not added to the person's history.

const QUERY_PERMISSION = { project: { database: ["query"] } } as const;
const savedQueryId = uuidSchema.describe(
  "The saved query's id, from list_saved_queries"
);
const savedQueryName = z
  .string()
  .trim()
  .min(1)
  .max(SAVED_QUERY_NAME_LIMIT)
  .describe("The saved query's name");
const savedQueryText = z
  .string()
  .min(1)
  .max(SAVED_QUERY_TEXT_LIMIT)
  .describe("The SQL to save");
const savedQueryDatabase = z
  .string()
  .min(1)
  .max(256)
  .nullable()
  .describe("The database it belongs to, or null for any in the environment");
const EDITOR_TEXT: AgentOutputFilter = { secretLines: ["text"] };

/** The environment's project, for the runner's permission pre-check. */
const projectOfEnvironment = async (
  input: { environment: string },
  scope: AccessScope
) => {
  const environmentId = await environmentIdOfRef(scope, input.environment);
  return environmentId ? { environmentId } : null;
};

/** The saved query's project, for the runner's permission pre-check. */
const projectOfSavedQuery = async (input: { id: string }) => {
  const projectId = await savedQueryProjectIdOf(input.id);
  return projectId ? { projectId } : null;
};

/** The environment an editor-data call names, as the core wants it. */
async function editorEnvironmentId(
  scope: AccessScope,
  input: { environment: string }
): Promise<string> {
  const id = await environmentIdOfRef(scope, input.environment);
  if (!id) throw targetNotFound();
  return id;
}

type EditorSpec<I extends z.ZodType, O> = {
  id: string & `${string}.${string}`;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  risk: ActionRisk;
  idempotent?: boolean;
  outputFilter?: AgentOutputFilter;
  projectOf: ActionDefinition<I>["projectOf"];
  params?: (input: z.infer<I>) => Record<string, string | number | undefined>;
  run(scope: AccessScope, input: z.infer<I>, via?: WriteVia): Promise<O>;
};

function editorAction<I extends z.ZodType, O>(
  spec: EditorSpec<I, O>
): AnyActionDefinition {
  return defineAction({
    id: spec.id as `${string}.${string}`,
    area: "dbClient",
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: spec.input,
    permission: QUERY_PERMISSION,
    strong: false,
    environment: "none",
    risk: spec.risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    ...(spec.idempotent && { idempotent: true }),
    ...(spec.outputFilter && { outputFilter: spec.outputFilter }),
    projectOf: spec.projectOf,
    summary: (input: z.infer<I>) => ({
      titleKey: `actions.${spec.id}`,
      params: definedParams(spec.params?.(input) ?? {}),
    }),
    run: (scope: AccessScope, input: z.infer<I>, ctx: ActionContext) =>
      spec.run(scope, input, writeViaOf(ctx)),
  });
}

/** The ids of the actions that write the person's editor data, not a database. */
export const EDITOR_DATA_WRITE_IDS: readonly string[] = [
  "dbClient.createSavedQuery",
  "dbClient.updateSavedQuery",
  "dbClient.deleteSavedQuery",
];

export const DB_CLIENT_EDITOR_ACTIONS: AnyActionDefinition[] = [
  editorAction({
    id: "dbClient.history",
    mcpName: "list_db_client_history",
    mcpTitle: "List my SQL run history",
    description:
      "List the person's own SQL run history on one database of an environment, newest first, 50 per page (kept 90 days): the text, statement kinds, outcome, duration and rows affected. Pass nextBefore as before for older runs. Runs by agents are not in it. Lines that hold a secret are replaced.",
    input: z.object({
      environment: environmentArg,
      database: z.string().min(1).max(256).describe("The database's name"),
      before: uuidSchema
        .optional()
        .describe("An entry id from nextBefore: the page older than it"),
    }),
    risk: "read",
    outputFilter: EDITOR_TEXT,
    projectOf: projectOfEnvironment,
    run: async (scope, input) =>
      listHistoryFor(
        scope,
        await editorEnvironmentId(scope, input),
        input.database,
        input.before
      ),
  }),
  editorAction({
    id: "dbClient.listSavedQueries",
    mcpName: "list_saved_queries",
    mcpTitle: "List saved SQL queries",
    description:
      "List the saved SQL queries of an environment's project: the person's own and the ones others shared with the project (name, SQL, database, whether shared, author, and whether the person may edit or delete it). Lines that hold a secret are replaced.",
    input: z.object({ environment: environmentArg }),
    risk: "read",
    outputFilter: EDITOR_TEXT,
    projectOf: projectOfEnvironment,
    run: async (scope, input) => ({
      queries: await listSavedQueriesFor(
        scope,
        await editorEnvironmentId(scope, input)
      ),
    }),
  }),
  editorAction({
    id: "dbClient.createSavedQuery",
    mcpName: "create_saved_query",
    mcpTitle: "Save a SQL query",
    description:
      "Save a SQL query for the person in an environment's project (at most 500 each); shared makes it visible to the project's members who may use the DB client. Saving runs nothing.",
    input: z.object({
      environment: environmentArg,
      name: savedQueryName,
      text: savedQueryText,
      database: savedQueryDatabase.optional(),
      shared: z
        .boolean()
        .optional()
        .describe("Share it with the project (default false)"),
    }),
    risk: "write",
    projectOf: projectOfEnvironment,
    params: (input) => ({ name: input.name, environment: input.environment }),
    run: async (scope, input, via) =>
      createSavedQueryFor(
        scope,
        {
          environmentId: await editorEnvironmentId(scope, input),
          database: input.database ?? null,
          name: input.name,
          text: input.text,
          shared: input.shared ?? false,
        },
        via
      ),
  }),
  editorAction({
    id: "dbClient.updateSavedQuery",
    mcpName: "update_saved_query",
    mcpTitle: "Change a saved SQL query",
    description:
      "Change the person's own saved query (name, SQL, database, shared); fields not named stay. Someone else's saved query cannot be changed.",
    input: z
      .object({
        id: savedQueryId,
        name: savedQueryName.optional(),
        text: savedQueryText.optional(),
        database: savedQueryDatabase.optional(),
        shared: z.boolean().optional(),
      })
      .refine(
        (input) =>
          input.name !== undefined ||
          input.text !== undefined ||
          input.database !== undefined ||
          input.shared !== undefined,
        { message: "Name at least one field to change" }
      ),
    risk: "write",
    idempotent: true,
    projectOf: projectOfSavedQuery,
    params: (input) => ({ id: input.id }),
    run: async (scope, input, via) => {
      const { id, ...patch } = input;
      return updateSavedQueryFor(scope, id, patch, via);
    },
  }),
  editorAction({
    id: "dbClient.deleteSavedQuery",
    mcpName: "delete_saved_query",
    mcpTitle: "Delete a saved SQL query",
    description:
      "Delete a saved SQL query by its id from list_saved_queries: the person's own, or a shared one for an org admin (cannot be undone; waits for the person's approval).",
    input: z.object({ id: savedQueryId }),
    risk: "destructive",
    projectOf: projectOfSavedQuery,
    params: (input) => ({ id: input.id }),
    run: async (scope, input, via) => deleteSavedQueryFor(scope, input.id, via),
  }),
];
