import { randomUUID } from "node:crypto";
import type { AccessScope } from "@/lib/access-scope";
import type { EnvironmentKind } from "@/lib/actions/types";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { redactLiterals } from "@/lib/assistant-db/redact";
import type { ServiceWithServer } from "@/lib/db/schema";
import {
  type DbClientDatabaseScope,
  type DbClientLevel,
  type DbClientLoginKind,
  dbClientAccess,
  isElevated,
  loginKindFor,
  planRun,
  type RunUnit,
} from "@/lib/db-client/access";
import {
  buildCatalog,
  catalogSql,
  type DbCatalog,
  type DbColumn,
  objectMetaOf,
  objectMetaSql,
  tableMetaOf,
  tableMetaSql,
} from "@/lib/db-client/catalog";
import type { StatementKind } from "@/lib/db-client/classify";
import { coLocatedDatabaseNames } from "@/lib/db-client/co-located";
import {
  type BuiltEdit,
  buildEditStatement,
  type EditTableMeta,
  type GridEdit,
  GridEditError,
} from "@/lib/db-client/edits";
import {
  dbClientConfirmRequired,
  dbClientConnectionLost,
  dbClientCursorExpired,
  dbClientDatabaseChanged,
  dbClientInvalidEdit,
  dbClientInvalidRead,
  dbClientNoPrimaryKey,
  dbClientNoTransaction,
  dbClientReadOnlyAccess,
  dbClientScriptTooLarge,
  dbClientTransactionAborted,
  dbClientTransactionOpen,
  dbClientWriteNeedsExecute,
  errorKindForLog,
  isCodedDbClientError,
} from "@/lib/db-client/errors";
import {
  type ColumnMeta,
  type DbHandle,
  openDbHandle,
} from "@/lib/db-client/handle";
import {
  AGENT_CELL_LIMIT,
  AGENT_PAGE_ROWS,
  CELL_LIMIT,
  PAGE_ROWS,
  RESULT_ROWS,
  STREAM_BATCH_ROWS,
} from "@/lib/db-client/limits";
import type { RunOutcome } from "@/lib/db-client/outcome";
import {
  closeDbClientSessions,
  dbClientEpoch,
  dbClientSessions,
  forceCloseSession,
  recordTransactionCommit,
  recordTransactionEnd,
  resetDbClientRegistryForTests,
} from "@/lib/db-client/registry";
import {
  agentSessionTag,
  commitTransaction,
  type DbClientSession,
  type OpenedConnection,
  probeTransaction,
  rollbackTransaction,
  SessionClosedWhileOpening,
  type SessionInfo,
  sameLogin,
} from "@/lib/db-client/sessions";
import { acquireSsh } from "@/lib/db-client/ssh-pool";
import {
  type StatementFailure,
  statementException,
  statementFailure,
} from "@/lib/db-client/statement-error";
import {
  nextCursor,
  planTableRead,
  type TableCursor,
  type TablePaging,
  TableReadError,
  type TableReadRequest,
} from "@/lib/db-client/table-read";
import { resolveTarget } from "@/lib/db-client/target";
import {
  environmentName,
  loadEnvironmentWithServers,
} from "@/lib/environments";
import type { ProjectPermissions } from "@/lib/permissions";
import type { DatabaseType } from "@/lib/services";
import { findService } from "@/lib/services";
import { teardownBlocks } from "@/lib/teardown/guard";
import { uuidSchema } from "@/lib/validation";
import { CodedHTTPException, forbidden, notFound } from "@/server/errors";
import {
  dbClientCredentials,
  dbClientLoginName,
  dbServiceRowOf,
  ensureDatabaseGrant,
} from "@/server/services/db-client-access";
import { teardownRunningError } from "@/server/services/teardown-runs";

// The DB client's actions (spec Goals 3, 5, 7-10), each a scope-taking core
// `…For(scope, environmentId, database, …)` so the routes and, later, the
// MCP and Assistant adapters share one implementation with its permission,
// environment rule, typed confirm and audit.
//
// Every core: the project must be visible (else 404) and grant
// database:query (else 403); the access level (lib/db-client/access) picks
// the session's login; opening a session first runs ensureDatabaseGrant
// (the database boundary: only the environment's own databases) and only
// then reads the credentials. The login is the barrier: a read session's
// write, or a data session's DDL, is refused by the engine and reported as
// dbClientPermissionDenied.
//
// Runs: the script is split and classified; statements that need the typed
// confirm (destructive ones; every non-read one for admin/infra outside the
// disposable kinds) refuse the run with dbClientConfirmRequired unless
// `confirmDatabase` is exactly the database name. Statements (on SQL Server
// whole batches) run in order and the run stops at the first failure. Each
// result returns its first 1,000 rows; up to 50,000 are kept in the session
// for "load more" (fetchMoreFor) within a memory budget; cell text and
// binary values are cut at 64 KiB (marked in `truncatedCells`).
//
// Audit: one `database.queryRun` activity row per executed run (SQL or grid
// edits) with the statements' text redacted of literals, their kinds,
// duration, rows affected and outcome; `database.transactionCommitted` and
// `database.transactionRolledBack` (with the reason: the user, idle, the
// session closing, a failed edit, a lost connection) for transactions. No
// literal, password or engine detail line is ever written.

export { CELL_LIMIT, PAGE_ROWS, RESULT_ROWS };
// Rows a session holds for a run (the pages returned and the rows kept for
// "load more"), roughly; past it a result is cut (`truncatedBy: "memory"`).
export const BUFFER_BUDGET_BYTES = 64 * 1024 * 1024;
// The same across every session of the app process.
export const PROCESS_BUFFER_BUDGET_BYTES = 256 * 1024 * 1024;
export const MAX_SCRIPT_LENGTH = 1_000_000;
export const MAX_EDITS = 1_000;
// Read sessions run on the read-only login, whose role default (10 s) is
// meant for the Assistant; people get the transaction idle time instead.
export const READ_STATEMENT_TIMEOUT_MS = 5 * 60_000;
// MySQL/MariaDB have no per-login idle timeout: an orphaned connection
// ends after this (2× the session idle close).
const MYSQL_WAIT_TIMEOUT_SECONDS = 1800;
const MAX_AUDIT_TEXT = 8_000;

/**
 * The actions as data for the MCP/Assistant adapters (batch 12,
 * lib/actions/areas/db-client): the permission each needs, and whether it
 * changes data (`byStatement`: the run plan's classification and typed
 * confirm decide, see planRun). `query` runs reads only (`readsOnly`),
 * `execute` any statement (batch 12a Ruling 3).
 */
export const DB_CLIENT_ACTIONS = {
  "dbClient.access": { permission: { database: ["query"] }, changes: "never" },
  "dbClient.listObjects": {
    permission: { database: ["query"] },
    changes: "never",
  },
  "dbClient.query": {
    permission: { database: ["query"] },
    changes: "never",
  },
  "dbClient.execute": {
    permission: { database: ["query"] },
    changes: "byStatement",
  },
  "dbClient.fetchMore": {
    permission: { database: ["query"] },
    changes: "never",
  },
  "dbClient.readTable": {
    permission: { database: ["query"] },
    changes: "never",
  },
  "dbClient.cancel": { permission: { database: ["query"] }, changes: "never" },
  "dbClient.applyEdits": {
    permission: { database: ["query"] },
    changes: "always",
  },
  "dbClient.commit": { permission: { database: ["query"] }, changes: "always" },
  // Discards only what the caller's own session changed and never
  // committed: a cleanup, which never asks (Ruling 25).
  "dbClient.rollback": {
    permission: { database: ["query"] },
    changes: "never",
  },
} as const satisfies Record<
  string,
  {
    permission: ProjectPermissions;
    changes: "never" | "always" | "byStatement";
  }
>;

// --- Sessions ------------------------------------------------------------------------

type Budgets = { sessionBytes: number; processBytes: number };
let budgets: Budgets = {
  sessionBytes: BUFFER_BUDGET_BYTES,
  processBytes: PROCESS_BUFFER_BUDGET_BYTES,
};

const sessions = () => dbClientSessions();

/** Closes every session and resets the timings and budgets (tests). */
export async function resetDbClientSessionsForTests(
  timings: { txIdleMs?: number; sessionIdleMs?: number } = {},
  budget: Partial<Budgets> = {}
): Promise<void> {
  await resetDbClientRegistryForTests(timings);
  budgets = {
    sessionBytes: budget.sessionBytes ?? BUFFER_BUDGET_BYTES,
    processBytes: budget.processBytes ?? PROCESS_BUFFER_BUDGET_BYTES,
  };
}

// --- Context -------------------------------------------------------------------------

type Context = {
  scope: AccessScope;
  environmentId: string;
  projectId: string;
  environmentName: string;
  database: string;
  service: ServiceWithServer;
  engine: DatabaseType;
  level: Exclude<DbClientLevel, "none">;
  login: DbClientLoginKind;
  // The database login the session connects as (while it is on).
  loginUser: string;
  elevated: boolean;
  // dbClientEpoch for the login when the checks began: a session that
  // finishes opening after the environment's sessions were closed since is
  // closed (sessionFor).
  epoch: number;
  // An agent's call: its own session (SessionInfo.agent).
  agent?: SessionInfo["agent"];
  // Rows per page and the cell cut: an agent's are smaller (Ruling 22).
  bounds: Bounds;
};

type Bounds = { pageRows: number; cellLimit: number };
const PERSON_BOUNDS: Bounds = { pageRows: PAGE_ROWS, cellLimit: CELL_LIMIT };
const AGENT_BOUNDS: Bounds = {
  pageRows: AGENT_PAGE_ROWS,
  cellLimit: AGENT_CELL_LIMIT,
};

const ALL_LOGINS: readonly DbClientLoginKind[] = ["full", "data", "read"];

function coded(
  status: 403 | 409,
  code: string,
  message: string,
  params?: Record<string, string | number>
): CodedHTTPException {
  return new CodedHTTPException(status, code, message, params);
}

/**
 * How a call reaches the cores: the agent it comes from (its own sessions,
 * its via on the rows; none for the person's UI calls), and whether it may
 * only read (an agent's query_database, batch 12a Ruling 24).
 */
type CallOptions = { via?: WriteVia; readsOnly?: boolean };

// An agent's read-only SQL Server session (Ruling 24): on the read-only
// login, apart from its session on its own level's login.
const READ_ONLY_TAG = "|readOnly";

/** An agent call's session binding; none for the person's UI calls. */
function agentOf(
  via: WriteVia | undefined,
  readOnlySession: boolean
): SessionInfo["agent"] {
  if (!via) return undefined;
  const { approvalId: _approval, ...standing } = via;
  const tag = agentSessionTag(via);
  return {
    tag: readOnlySession ? `${tag}${READ_ONLY_TAG}` : tag,
    via: standing as WriteVia,
  };
}

/**
 * The login a session of the scope uses on the environment's database:
 * the level's (a shared binding's data access reads), the read-only login
 * for an admin/infra elevation whose full login is off, and the read-only
 * login for a read-only call on SQL Server (it has no read-only
 * transaction). `loginUser` is null when that login is off.
 */
async function sessionLoginOf(
  scope: AccessScope,
  environment: Parameters<typeof isElevated>[1],
  service: ServiceWithServer,
  level: Exclude<DbClientLevel, "none">,
  readsOnly: boolean
): Promise<{
  login: DbClientLoginKind;
  elevated: boolean;
  loginUser: string | null;
}> {
  if (readsOnly && service.dbType === "mssql") {
    return {
      login: "read",
      elevated: false,
      loginUser: (await dbClientLoginName(service, "read")) ?? null,
    };
  }
  const login = loginKindFor(
    level,
    service.dbKind === "shared"
  ) as DbClientLoginKind;
  const elevated = isElevated(scope, environment);
  const loginUser = await dbClientLoginName(service, login);
  // Admin/infra on release, prod or no kind while the full login is off:
  // they read with the read-only login (level stays `full`, the session's
  // login is `read`) rather than being refused.
  if (!loginUser && elevated) {
    const readUser = await dbClientLoginName(service, "read");
    if (readUser)
      return { login: "read", elevated: false, loginUser: readUser };
  }
  return { login, elevated, loginUser: loginUser ?? null };
}

/**
 * What the agent runner needs to know about a DB client call's target
 * before it runs (lib/actions/areas/db-client): the environment's kind, its
 * database engine and the login the call would run on (null: none, the
 * core refuses). Null when the scope can't see the environment.
 */
export async function dbClientTargetFor(
  scope: AccessScope,
  environmentId: string,
  opts: { readsOnly?: boolean } = {}
): Promise<{
  id: string;
  kind: EnvironmentKind | null;
  engine: DatabaseType | null;
  login: DbClientLoginKind | null;
} | null> {
  if (!uuidSchema.safeParse(environmentId).success) return null;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment || !scope.projectRoles[environment.projectId]) return null;
  const service = findService(environment, "db");
  const level = dbClientAccess(scope, environment);
  const login =
    level === "none" || !service?.dbType
      ? null
      : (
          await sessionLoginOf(
            scope,
            environment,
            service,
            level,
            opts.readsOnly ?? false
          )
        ).login;
  return {
    id: environment.id,
    kind: environment.kind,
    engine: service?.dbType ?? null,
    login,
  };
}

async function contextFor(
  scope: AccessScope,
  environmentId: string,
  database: string,
  call: CallOptions = {}
): Promise<Context> {
  if (!uuidSchema.safeParse(environmentId).success) notFound();
  // Before anything is read: a close of the environment's sessions from now
  // on reaches a session this call opens.
  const epochs = Object.fromEntries(
    ALL_LOGINS.map((login) => [login, dbClientEpoch(environmentId, login)])
  ) as Record<DbClientLoginKind, number>;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment || !scope.projectRoles[environment.projectId]) notFound();
  const level = dbClientAccess(scope, environment);
  if (level === "none") forbidden();
  // A teardown takes the logins and the database away: nothing runs while
  // it is under way, and what is still open closes (rolled back, recorded).
  if (await teardownBlocks(environmentId)) {
    await closeDbClientSessions(environmentId);
    throw teardownRunningError();
  }
  const service = findService(environment, "db");
  if (!(service?.dbType && service.dbName)) {
    throw coded(409, "dbClientNoDatabase", "This environment has no database");
  }
  if (
    typeof database !== "string" ||
    database.length === 0 ||
    database.length > 256
  ) {
    throw coded(
      409,
      "dbClientDatabaseNotAllowed",
      "Not one of this environment's databases",
      { database: String(database).slice(0, 256) }
    );
  }
  const readsOnly = call.readsOnly ?? false;
  const { login, elevated, loginUser } = await sessionLoginOf(
    scope,
    environment,
    service,
    level,
    readsOnly
  );
  const ctx: Context = {
    scope,
    environmentId,
    projectId: environment.projectId,
    environmentName: (await environmentName(environmentId)) ?? environment.name,
    database,
    service,
    engine: service.dbType,
    level,
    login,
    loginUser: loginUser ?? "",
    elevated,
    epoch: epochs[login],
    ...(call.via && {
      agent: agentOf(call.via, readsOnly && service.dbType === "mssql"),
    }),
    bounds: call.via ? AGENT_BOUNDS : PERSON_BOUNDS,
  };
  // The login must still be on (access may have been turned off since the
  // session opened; dropping a role doesn't end its connections): else the
  // caller's session closes (rolled back, recorded) and the call is refused.
  if (!loginUser) {
    const open = sessions().get(infoOf(ctx));
    if (open) await forceCloseSession(open);
    const [code, message] = MISSING_LOGIN[ctx.login];
    throw coded(409, code, message);
  }
  return ctx;
}

/**
 * The caller's open session, if it still connects as the login the
 * caller's access asks for now; one opened under other access (a role or
 * environment kind changed, a login replaced) is closed (rolled back,
 * recorded) and not returned.
 */
async function ownSession(ctx: Context): Promise<DbClientSession | undefined> {
  const session = sessions().get(infoOf(ctx));
  if (!session) return undefined;
  if (sameLogin(session.info, infoOf(ctx))) return session;
  await forceCloseSession(session);
  return undefined;
}

/**
 * An agent's read-only SQL Server session (query_database's), next to the
 * one `ctx` names: its results are fetched and its statement canceled with
 * the same tools.
 */
function agentReadOnlySession(ctx: Context): DbClientSession | undefined {
  const { agent } = ctx;
  if (!agent || ctx.engine !== "mssql" || agent.tag.endsWith(READ_ONLY_TAG)) {
    return undefined;
  }
  return sessions().get({
    userId: ctx.scope.userId,
    environmentId: ctx.environmentId,
    database: ctx.database,
    agent: { ...agent, tag: `${agent.tag}${READ_ONLY_TAG}` },
  });
}

function infoOf(ctx: Context): SessionInfo {
  return {
    userId: ctx.scope.userId,
    environmentId: ctx.environmentId,
    database: ctx.database,
    environmentName: ctx.environmentName,
    projectId: ctx.projectId,
    engine: ctx.engine,
    login: ctx.login,
    loginUser: ctx.loginUser,
    ...(ctx.agent && { agent: ctx.agent }),
  };
}

const MISSING_LOGIN: Record<DbClientLoginKind, [string, string]> = {
  full: ["dbClientDisabled", "DB client access is off for this environment"],
  data: [
    "dbClientDataLoginMissing",
    "This environment has no data login for the DB client",
  ],
  read: [
    "dbClientReadOnlyLoginMissing",
    "Read-only access needs the read-only login, which is off",
  ],
};

/**
 * A new driver connection for the session: the boundary and grant first
 * (ensureDatabaseGrant), then the credentials as stored after it.
 */
async function connect(ctx: Context): Promise<OpenedConnection> {
  await ensureDatabaseGrant(ctx.service, ctx.database, ctx.login);
  const fresh = await loadEnvironmentWithServers(ctx.environmentId);
  const service = (fresh && findService(fresh, "db")) ?? ctx.service;
  const creds = await dbClientCredentials(service, ctx.login);
  if (!creds) {
    const [code, message] = MISSING_LOGIN[ctx.login];
    throw coded(409, code, message);
  }
  const row = await dbServiceRowOf(service);
  const lease = await acquireSsh(service.serverId);
  let handle: DbHandle | null = null;
  try {
    const target = await resolveTarget(row, ctx.database, lease.client);
    handle = await openDbHandle(
      target,
      creds,
      lease.client,
      ctx.login === "read"
        ? { statementTimeoutMs: READ_STATEMENT_TIMEOUT_MS }
        : {}
    );
    await initSession(ctx.engine, handle, ctx.login);
    return { handle, release: () => lease.release() };
  } catch (error) {
    await handle?.close().catch(() => {});
    lease.release();
    if (isCodedDbClientError(error) || error instanceof CodedHTTPException) {
      throw error;
    }
    throw statementException(
      statementFailure(ctx.engine, error, {
        cancelRequested: false,
        timeoutSeconds: null,
      })
    );
  }
}

/** Session settings: timeouts the logins don't carry themselves. */
async function initSession(
  engine: DatabaseType,
  handle: DbHandle,
  login: DbClientLoginKind
): Promise<void> {
  const read = login === "read";
  if (engine === "postgres") {
    if (read) {
      await handle.run(`set statement_timeout = ${READ_STATEMENT_TIMEOUT_MS}`);
    }
    return;
  }
  if (engine === "mysql") {
    await handle.run(
      `SET SESSION wait_timeout = ${MYSQL_WAIT_TIMEOUT_SECONDS}`
    );
    if (!read) return;
    const version = await handle.run("SELECT VERSION()", [], { maxRows: 1 });
    const mariadb = /mariadb/i.test(String(version.rows[0]?.[0] ?? ""));
    await handle.run(
      mariadb
        ? `SET SESSION max_statement_time = ${READ_STATEMENT_TIMEOUT_MS / 1000}`
        : `SET SESSION max_execution_time = ${READ_STATEMENT_TIMEOUT_MS}`
    );
  }
  // SQL Server: the request timeout (openDbHandle's statementTimeoutMs).
}

/**
 * The caller's session, opened when there is none. One whose environment's
 * sessions were closed while it opened (access turned off, a teardown
 * started) is closed again: the caller gets that call's refusal, else
 * dbClientConnectionLost (the next call opens a new one).
 */
async function sessionFor(ctx: Context): Promise<DbClientSession> {
  try {
    return await sessions().open(
      infoOf(ctx),
      () => connect(ctx),
      () => dbClientEpoch(ctx.environmentId, ctx.login) !== ctx.epoch
    );
  } catch (error) {
    if (!(error instanceof SessionClosedWhileOpening)) throw error;
    await contextFor(ctx.scope, ctx.environmentId, ctx.database, {
      via: ctx.agent?.via,
      readsOnly: ctx.agent?.tag.endsWith(READ_ONLY_TAG),
    });
    throw dbClientConnectionLost();
  }
}

/** Begins the READ ONLY transaction an agent's read-only run is (Ruling 24). */
const READ_ONLY_BEGIN: Record<"postgres" | "mysql", string> = {
  postgres: "begin transaction read only",
  mysql: "START TRANSACTION READ ONLY",
};

/** A running call stops before its next statement (see runQueryFor). */
const stopped = (session: DbClientSession) =>
  session.closed || session.cancelRequested;

const CANCELED: StatementFailure = { code: "dbClientCanceled", params: {} };

function failureOf(session: DbClientSession, error: unknown): StatementFailure {
  return statementFailure(session.info.engine, error, {
    cancelRequested: session.cancelRequested,
    timeoutSeconds:
      session.info.login === "read" ? READ_STATEMENT_TIMEOUT_MS / 1000 : null,
  });
}

/** After statements ran: what the engine says about the transaction. */
/**
 * Whether the connection's current database is no longer the session's
 * (a `USE` on SQL Server or MySQL; Postgres can't switch). SQL Server names
 * compare case-insensitively, as its default collation does; a failed probe
 * counts as unchanged.
 */
async function switchedDatabase(session: DbClientSession): Promise<boolean> {
  const engine = session.info.engine;
  if (engine === "postgres") return false;
  let current: unknown;
  try {
    const result = await session.handle.run(
      engine === "mssql" ? "SELECT DB_NAME()" : "SELECT DATABASE()",
      [],
      { maxRows: 1 }
    );
    current = result.rows[0]?.[0];
  } catch {
    return false;
  }
  if (typeof current !== "string") return current !== undefined;
  const expected = session.info.database;
  return engine === "mssql"
    ? current.toLowerCase() !== expected.toLowerCase()
    : current !== expected;
}

async function syncTransaction(session: DbClientSession): Promise<void> {
  if (session.closed) return;
  let open: boolean;
  try {
    open = await probeTransaction(session);
  } catch {
    open = session.inTransaction;
  }
  // The user ended the handle's transaction with a COMMIT/ROLLBACK of
  // their own: settle the handle's state.
  if (!open && session.handle.inTransaction) {
    await session.handle.rollback().catch(() => {});
  }
  session.engineTx = open && !session.handle.inTransaction;
}

// --- Results ---------------------------------------------------------------------

export type RunStatementResult = {
  index: number;
  kind: StatementKind;
  start: number;
  end: number;
  batch: number;
  columns: ColumnMeta[];
  // The first page.
  rows: unknown[][];
  // Rows read (the first page and the kept rest).
  rowCount: number;
  rowsAffected: number | null;
  // More rows existed than were kept (50,000, or the memory budget).
  truncated: boolean;
  // Why: the 50,000-row cap, or the session's or process's memory budget.
  truncatedBy: "rows" | "memory" | null;
  moreResultSets: boolean;
  durationMs: number;
  // "Load more" for the rows past the first page; null when there are none.
  cursorId: string | null;
  // [row, column] of the first page's cells cut at CELL_LIMIT.
  truncatedCells: [number, number][];
};

export type RunStatementError = {
  index: number;
  kind: StatementKind;
  start: number;
  end: number;
  batch: number;
  error: StatementFailure;
};

export type { RunOutcome };

/** What runQueryFor hands to `onRecorded` (history, Task 5). */
export type RecordedRun = {
  runId: string;
  userId: string;
  projectId: string;
  environmentId: string;
  database: string;
  script: string;
  kinds: StatementKind[];
  durationMs: number;
  outcome: RunOutcome;
  errorCode: string | null;
  rowsAffected: number | null;
};

type Cell = { value: unknown; cut: boolean; size: number };

const jsonText = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    typeof v === "bigint" ? v.toString() : v
  ) ?? String(value);

/**
 * A cell as the client gets it, cut at CELL_LIMIT: text and binary as they
 * are, dates as dates, and anything structured the drivers parse (json,
 * jsonb, arrays, MySQL JSON) as its JSON text, so its size is known and
 * bounded like text.
 */
function limitCell(value: unknown, limit = CELL_LIMIT): Cell {
  if (value instanceof Uint8Array) {
    return value.byteLength > limit
      ? { value: value.subarray(0, limit), cut: true, size: limit }
      : { value, cut: false, size: value.byteLength };
  }
  if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    return limitCell(jsonText(value), limit);
  }
  if (typeof value === "string") {
    return value.length > limit
      ? { value: value.slice(0, limit), cut: true, size: limit * 2 }
      : { value, cut: false, size: value.length * 2 };
  }
  return { value, cut: false, size: 16 };
}

function bufferedBytes(session: DbClientSession): number {
  let bytes = 0;
  for (const cursor of session.cursors.values()) bytes += cursor.bytes;
  return bytes;
}

/** Rows kept for "load more" by every session of the process. */
function processBufferedBytes(): number {
  let bytes = 0;
  for (const session of sessions().list()) bytes += bufferedBytes(session);
  return bytes;
}

/**
 * Runs one unit and reads its rows within the memory budgets: the session's
 * and the process's, less what this run already returned or kept (`run`).
 * Rows past a budget are dropped (`truncatedBy: "memory"`).
 */
async function runUnit(
  session: DbClientSession,
  unit: RunUnit,
  index: number,
  run: { usedBytes: number },
  bounds: Bounds
): Promise<RunStatementResult> {
  const { pageRows, cellLimit } = bounds;
  const rows: unknown[][] = [];
  const truncatedCells: [number, number][] = [];
  const budget =
    Math.min(
      budgets.sessionBytes - bufferedBytes(session),
      budgets.processBytes - processBufferedBytes()
    ) - run.usedBytes;
  let bytes = 0;
  let overBudget = false;
  const summary = await session.handle.stream(
    unit.text,
    (page) => {
      for (const row of page) {
        if (overBudget) return;
        const r = rows.length;
        let rowBytes = 32;
        const cut: [number, number][] = [];
        const values = row.map((value, c) => {
          const cell = limitCell(value, cellLimit);
          if (cell.cut) cut.push([r, c]);
          rowBytes += cell.size;
          return cell.value;
        });
        if (bytes + rowBytes > budget) {
          overBudget = true;
          return;
        }
        bytes += rowBytes;
        rows.push(values);
        truncatedCells.push(...cut);
      }
    },
    // Small batches: whole rows are held only until this callback cuts them.
    { pageSize: STREAM_BATCH_ROWS, maxRows: RESULT_ROWS }
  );
  let cursorId: string | null = null;
  if (rows.length > pageRows) {
    cursorId = randomUUID();
    session.cursors.set(cursorId, {
      id: cursorId,
      rows,
      next: pageRows,
      truncatedCells,
      bytes,
    });
  } else {
    run.usedBytes += bytes;
  }
  return {
    index,
    kind: unit.kind,
    start: unit.start,
    end: unit.end,
    batch: unit.batch,
    columns: summary.columns,
    rows: rows.slice(0, pageRows),
    rowCount: rows.length,
    rowsAffected: summary.rowsAffected,
    truncated: summary.truncated || overBudget,
    truncatedBy: overBudget ? "memory" : summary.truncated ? "rows" : null,
    moreResultSets: summary.moreResultSets,
    durationMs: summary.durationMs,
    cursorId,
    truncatedCells: truncatedCells.filter(([r]) => r < pageRows),
  };
}

// --- Audit -------------------------------------------------------------------------

function auditText(engine: DatabaseType, statements: string[]): string {
  const text = statements.map((s) => redactLiterals(s, engine)).join(";\n");
  return text.length > MAX_AUDIT_TEXT
    ? `${text.slice(0, MAX_AUDIT_TEXT)}…`
    : text;
}

async function auditRun(
  ctx: Context,
  run: {
    source: "sql" | "grid";
    statements: string[];
    kinds: StatementKind[];
    durationMs: number;
    rowsAffected: number | null;
    outcome: RunOutcome;
    errorCode: string | null;
    confirmed: boolean;
    via?: WriteVia;
  }
): Promise<void> {
  await recordActivity({
    actorId: ctx.scope.userId,
    action: "database.queryRun",
    entityType: "environment",
    entityId: ctx.environmentId,
    data: {
      environment: ctx.environmentName,
      database: ctx.database,
      access: ctx.login,
      source: run.source,
      count: run.statements.length,
      kinds: run.kinds.join(","),
      statements: auditText(ctx.engine, run.statements),
      durationMs: run.durationMs,
      rowsAffected: run.rowsAffected ?? -1,
      outcome: run.outcome,
      ...(run.errorCode && { errorCode: run.errorCode }),
      ...(run.confirmed && { confirmed: "true" }),
      ...viaActivityData(run.via),
    },
  });
}

const outcomeOf = (failure: StatementFailure | null): RunOutcome =>
  failure === null
    ? "ok"
    : failure.code === "dbClientCanceled"
      ? "canceled"
      : "error";

const sumAffected = (values: (number | null)[]): number | null =>
  values.reduce<number | null>(
    (sum, v) => (v === null ? sum : (sum ?? 0) + v),
    null
  );

// --- Cores ---------------------------------------------------------------------------

/** The caller's access to an environment's database, for the UI's badge. */
export async function dbClientAccessFor(
  scope: AccessScope,
  environmentId: string,
  opts: { via?: WriteVia } = {}
): Promise<{
  level: Exclude<DbClientLevel, "none">;
  login: DbClientLoginKind;
  elevated: boolean;
  engine: DatabaseType;
  database: string;
  // What the database picker must not offer (the boundary's rule).
  databaseScope: DbClientDatabaseScope;
}> {
  if (!uuidSchema.safeParse(environmentId).success) notFound();
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) notFound();
  const service = findService(environment, "db");
  const ctx = await contextFor(
    scope,
    environmentId,
    service?.dbName ?? "",
    opts
  );
  const database = ctx.service.dbName as string;
  return {
    level: ctx.level,
    login: ctx.login,
    elevated: ctx.elevated,
    engine: ctx.engine,
    database,
    databaseScope:
      ctx.service.dbKind === "shared"
        ? { only: database, others: [] }
        : { only: null, others: await coLocatedDatabaseNames(ctx.service) },
  };
}

/** Schemas, tables and views with columns and primary keys (Goals 5-6). */
export async function listObjectsFor(
  scope: AccessScope,
  environmentId: string,
  database: string,
  opts: { via?: WriteVia } = {}
): Promise<DbCatalog> {
  const ctx = await contextFor(scope, environmentId, database, opts);
  const session = await sessionFor(ctx);
  return sessions().exclusive(session, async () => {
    const sql = catalogSql(ctx.engine);
    try {
      const objects = await session.handle.run(sql.objects, [], {
        maxRows: RESULT_ROWS,
      });
      const columns = await session.handle.run(sql.columns, [], {
        maxRows: RESULT_ROWS,
      });
      return buildCatalog(
        objects.rows,
        columns.rows,
        objects.truncated || columns.truncated
      );
    } catch (error) {
      if (isCodedDbClientError(error)) throw error;
      throw statementException(failureOf(session, error));
    }
  });
}

export type TablePage = {
  columns: DbColumn[];
  primaryKey: string[];
  paging: TablePaging;
  rows: unknown[][];
  // [row, column] of cells cut at CELL_LIMIT.
  truncatedCells: [number, number][];
  // Where the next page starts; null after the last one.
  next: TableCursor | null;
  // The session holds an open transaction (grid edits, or one begun in SQL).
  inTransaction: boolean;
};

const READ_SAVEPOINT = "menara_db_client_read";

/**
 * One page of a table or view for the Data tab (Goal 6): the object's
 * columns and primary key from the catalog (sort and filter names must be
 * among them), then one parameterized SELECT (lib/db-client/table-read):
 * keyset paging by the whole primary key when the sort is the key, else
 * offset paging. A read at every access level, like the catalog: no audit
 * row, no history. Cells are cut at 64 KiB; a page that would pass the
 * memory budgets ends early (the next cursor starts after the last row
 * kept). On Postgres a read inside an open transaction runs under a
 * savepoint, so a failing filter (a value the column's type refuses)
 * doesn't doom the user's pending edits.
 */
export async function readTableFor(
  scope: AccessScope,
  environmentId: string,
  database: string,
  request: TableReadRequest,
  opts: { via?: WriteVia } = {}
): Promise<TablePage> {
  const ctx = await contextFor(scope, environmentId, database, opts);
  const label = `${request.schema}.${request.table}`;
  const session = await sessionFor(ctx);
  return sessions().exclusive(session, async () => {
    const run = async (sql: string, params: unknown[], maxRows: number) => {
      try {
        return await session.handle.run(sql, params, { maxRows });
      } catch (error) {
        if (isCodedDbClientError(error)) throw error;
        throw statementException(failureOf(session, error));
      }
    };
    const meta = objectMetaOf(
      (
        await run(
          objectMetaSql(ctx.engine),
          [request.schema, request.table],
          RESULT_ROWS
        )
      ).rows
    );
    if (!meta) throw dbClientInvalidRead(label, "unknownTable");
    let plan: ReturnType<typeof planTableRead>;
    try {
      plan = planTableRead(ctx.engine, meta, request);
    } catch (error) {
      if (!(error instanceof TableReadError)) throw error;
      throw dbClientInvalidRead(label, error.reason, error.column);
    }
    // Drivers take bytes as a Buffer (mssql infers VarBinary only for one).
    const params = plan.params.map((p) =>
      p instanceof Uint8Array ? Buffer.from(p) : p
    );
    const savepoint = ctx.engine === "postgres" && session.inTransaction;
    if (savepoint) await run(`savepoint ${READ_SAVEPOINT}`, [], 1);
    let result: Awaited<ReturnType<DbHandle["run"]>>;
    try {
      result = await run(plan.sql, params, plan.limit + 1);
    } catch (error) {
      if (savepoint) {
        await session.handle
          .run(`rollback to savepoint ${READ_SAVEPOINT}`, [], { maxRows: 1 })
          .catch(() => {});
      }
      await syncTransaction(session);
      throw error;
    }
    if (savepoint) await run(`release savepoint ${READ_SAVEPOINT}`, [], 1);

    const budget = Math.min(
      budgets.sessionBytes - bufferedBytes(session),
      budgets.processBytes - processBufferedBytes()
    );
    const rows: unknown[][] = [];
    const truncatedCells: [number, number][] = [];
    let bytes = 0;
    for (const row of result.rows.slice(0, plan.limit)) {
      let rowBytes = 32;
      const cut: [number, number][] = [];
      const values = row.map((value, c) => {
        const cell = limitCell(value, ctx.bounds.cellLimit);
        if (cell.cut) cut.push([rows.length, c]);
        rowBytes += cell.size;
        return cell.value;
      });
      // At least one row, so paging always moves on.
      if (rows.length > 0 && bytes + rowBytes > budget) break;
      bytes += rowBytes;
      rows.push(values);
      truncatedCells.push(...cut);
    }
    const more = rows.length < result.rows.length;
    const last = result.rows[rows.length - 1];
    return {
      columns: meta.columns,
      primaryKey: meta.primaryKey,
      paging: plan.paging,
      rows,
      truncatedCells,
      next: more && last ? nextCursor(plan, meta, last, rows.length) : null,
      inTransaction: session.inTransaction,
    };
  });
}

/**
 * Runs a script (Goal 5). Refuses with dbClientConfirmRequired (the
 * statements' indexes, never their text) unless `confirmDatabase` is the
 * database's exact name when any statement needs the typed confirm; with
 * dbClientBusy while the session runs another statement. Statement
 * failures come back in `results` (the run stops there), coded.
 * `readsOnly` (an agent's query_database, batch 12a Ruling 3) refuses a
 * script with any statement that is not a read (dbClientWriteNeedsExecute)
 * before anything runs.
 */
export async function runQueryFor(
  scope: AccessScope,
  environmentId: string,
  database: string,
  script: string,
  opts: {
    confirmDatabase?: string;
    readsOnly?: boolean;
    via?: WriteVia;
    onRecorded?: (run: RecordedRun) => void | Promise<void>;
  } = {}
): Promise<{
  runId: string;
  results: (RunStatementResult | RunStatementError)[];
  inTransaction: boolean;
}> {
  if (typeof script !== "string" || script.length > MAX_SCRIPT_LENGTH) {
    throw dbClientScriptTooLarge(MAX_SCRIPT_LENGTH);
  }
  const ctx = await contextFor(scope, environmentId, database, opts);
  const plan = planRun(ctx.engine, script, {
    login: ctx.login,
    elevated: ctx.elevated,
  });
  if (opts.readsOnly) {
    const writes = plan.statements.flatMap((s, i) =>
      s.kind === "read" ? [] : [i]
    );
    if (writes.length > 0) throw dbClientWriteNeedsExecute(writes);
  }
  const confirmed = plan.confirm.length > 0;
  if (confirmed && opts.confirmDatabase !== database) {
    throw dbClientConfirmRequired(database, plan.confirm);
  }
  const runId = randomUUID();
  if (plan.units.length === 0) {
    const existing = await ownSession(ctx);
    return {
      runId,
      results: [],
      inTransaction: existing?.inTransaction ?? false,
    };
  }
  const session = await sessionFor(ctx);
  // Postgres and MySQL/MariaDB enforce a read-only call in the engine: the
  // run is one READ ONLY transaction (Ruling 24), which can't nest in an
  // open one. SQL Server has none: its read-only calls run on the read-only
  // login (contextFor).
  const readOnlyTransaction = opts.readsOnly === true && ctx.engine !== "mssql";
  if (readOnlyTransaction && session.inTransaction) {
    throw dbClientTransactionOpen();
  }
  const results: (RunStatementResult | RunStatementError)[] = [];
  const ran: RunUnit[] = [];
  let failure: StatementFailure | null = null;
  let databaseChanged = false;
  const started = performance.now();
  await sessions().exclusive(session, async () => {
    // A new run's results replace the last run's kept rows.
    session.cursors.clear();
    const usage = { usedBytes: 0 };
    if (readOnlyTransaction && ctx.engine !== "mssql") {
      try {
        await session.handle.run(READ_ONLY_BEGIN[ctx.engine], [], {
          maxRows: 1,
        });
      } catch (error) {
        if (isCodedDbClientError(error)) throw error;
        throw statementException(failureOf(session, error));
      }
    }
    for (const [index, unit] of plan.units.entries()) {
      // Canceled or closed (a forced close rolls back on this connection):
      // no further statement runs, it would autocommit.
      if (stopped(session)) {
        failure = CANCELED;
        results.push({
          index,
          kind: unit.kind,
          start: unit.start,
          end: unit.end,
          batch: unit.batch,
          error: failure,
        });
        break;
      }
      ran.push(unit);
      try {
        const result = await runUnit(session, unit, index, usage, ctx.bounds);
        // MySQL's KILL QUERY makes SLEEP() return 1 instead of failing: a
        // read the user canceled counts as canceled either way. A write
        // that completed did change data: reported as it is.
        if (
          session.info.engine === "mysql" &&
          session.cancelRequested &&
          unit.kind === "read"
        ) {
          throw Object.assign(new Error("canceled"), {
            errno: 1317,
            code: "ER_QUERY_INTERRUPTED",
          });
        }
        results.push(result);
      } catch (error) {
        failure = failureOf(session, error);
        results.push({
          index,
          kind: unit.kind,
          start: unit.start,
          end: unit.end,
          batch: unit.batch,
          error: failure,
        });
        break;
      }
    }
    if (
      (failure as StatementFailure | null)?.code === "dbClientConnectionLost"
    ) {
      await sessions().close(session, "connectionLost");
      return;
    }
    // Nothing to keep: a read-only transaction ends with a rollback (not
    // recorded: no transaction of the caller's ended).
    if (readOnlyTransaction && !session.closed) {
      await rollbackTransaction(session).catch(() => {});
    }
    // A `USE` moved the connection to another database (SQL Server,
    // MySQL): the session closes, rolling back what it held (recorded),
    // and the run is answered dbClientDatabaseChanged.
    if (!session.closed && (await switchedDatabase(session))) {
      databaseChanged = true;
      await syncTransaction(session);
      // From inside the running call: not waiting for itself.
      await sessions().close(session, "sessionClosed", false);
      return;
    }
    await syncTransaction(session);
  });
  const durationMs = Math.round(performance.now() - started);
  const statements = ran.flatMap((u) =>
    u.statements.map((i) => plan.statements[i]?.text ?? "")
  );
  const kinds = ran.flatMap((u) =>
    u.statements.map((i) => plan.statements[i]?.kind ?? "destructive")
  );
  const rowsAffected = sumAffected(
    results.map((r) => ("error" in r ? null : r.rowsAffected))
  );
  const finalFailure = failure as StatementFailure | null;
  const outcome = databaseChanged ? "error" : outcomeOf(finalFailure);
  const errorCode = databaseChanged
    ? "dbClientDatabaseChanged"
    : (finalFailure?.code ?? null);
  await auditRun(ctx, {
    source: "sql",
    statements,
    kinds,
    durationMs,
    rowsAffected,
    outcome,
    errorCode,
    confirmed,
    via: opts.via,
  });
  if (opts.onRecorded) {
    try {
      await opts.onRecorded({
        runId,
        userId: scope.userId,
        projectId: ctx.projectId,
        environmentId,
        database,
        script,
        kinds,
        durationMs,
        outcome,
        errorCode,
        rowsAffected,
      });
    } catch (error) {
      // Never the error itself: it can carry the script's literals.
      console.error(
        `Recording a DB client run failed: ${errorKindForLog(error)}`
      );
    }
  }
  if (databaseChanged) throw dbClientDatabaseChanged(database);
  return { runId, results, inTransaction: session.inTransaction };
}

/** Cancels the caller's running statement on that database, if any. */
export async function cancelQueryFor(
  scope: AccessScope,
  environmentId: string,
  database: string,
  opts: { via?: WriteVia } = {}
): Promise<{ canceled: boolean }> {
  const ctx = await contextFor(scope, environmentId, database, opts);
  const session = [await ownSession(ctx), agentReadOnlySession(ctx)].find(
    (s) => s?.busy
  );
  if (!session) return { canceled: false };
  session.cancelRequested = true;
  try {
    await session.handle.cancel();
  } catch {
    return { canceled: false };
  }
  return { canceled: true };
}

/** The next page of a result's kept rows (dbClientCursorExpired once gone). */
export async function fetchMoreFor(
  scope: AccessScope,
  environmentId: string,
  database: string,
  cursorId: string,
  opts: { via?: WriteVia } = {}
): Promise<{
  rows: unknown[][];
  // Index of the first row in the whole result.
  offset: number;
  truncatedCells: [number, number][];
  cursorId: string | null;
}> {
  const ctx = await contextFor(scope, environmentId, database, opts);
  const session = [await ownSession(ctx), agentReadOnlySession(ctx)].find((s) =>
    s?.cursors.has(cursorId)
  );
  const cursor = session?.cursors.get(cursorId);
  if (!(session && cursor)) throw dbClientCursorExpired();
  const offset = cursor.next;
  const rows = cursor.rows.slice(offset, offset + ctx.bounds.pageRows);
  cursor.next += rows.length;
  const truncatedCells = cursor.truncatedCells
    .filter(([r]) => r >= offset && r < cursor.next)
    .map(([r, c]): [number, number] => [r - offset, c]);
  const done = cursor.next >= cursor.rows.length;
  if (done) session.cursors.delete(cursorId);
  return { rows, offset, truncatedCells, cursorId: done ? null : cursorId };
}

export type AppliedEdit =
  | { index: number; sql: string; rowsAffected: number | null }
  | { index: number; sql: string; error: StatementFailure };

const tableLabel = (t: GridEdit["table"]) => `${t.schema}.${t.name}`;

async function tableMeta(
  session: DbClientSession,
  table: GridEdit["table"]
): Promise<EditTableMeta> {
  let rows: unknown[][];
  try {
    rows = (
      await session.handle.run(
        tableMetaSql(session.info.engine),
        [table.schema, table.name],
        { maxRows: RESULT_ROWS }
      )
    ).rows;
  } catch (error) {
    if (isCodedDbClientError(error)) throw error;
    throw statementException(failureOf(session, error));
  }
  const meta = tableMetaOf(rows);
  if (!meta) throw dbClientInvalidEdit(tableLabel(table), "unknownTable");
  if (meta.primaryKey.length === 0) {
    throw dbClientNoPrimaryKey(tableLabel(table));
  }
  return meta;
}

function validEdits(edits: unknown): GridEdit[] {
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > MAX_EDITS) {
    throw dbClientInvalidEdit("", "count");
  }
  for (const edit of edits as GridEdit[]) {
    if (
      typeof edit?.table?.schema !== "string" ||
      typeof edit.table.name !== "string" ||
      !["update", "insert", "delete"].includes(edit.op)
    ) {
      throw dbClientInvalidEdit("", "shape");
    }
  }
  return edits as GridEdit[];
}

/**
 * Applies grid edits (Goal 7) in the session's transaction, beginning one
 * when none is open, and keeps it open for commitFor / rollbackFor. Rows
 * are addressed by the table's whole primary key with parameters only
 * (dbClientNoPrimaryKey for a table without one). A failing statement
 * rolls the whole transaction back (recorded) and is returned coded. A
 * read session is refused (dbClientReadOnlyAccess); admin/infra outside the
 * disposable kinds confirm by typing the database name.
 */
export async function applyEditsFor(
  scope: AccessScope,
  environmentId: string,
  database: string,
  edits: GridEdit[],
  opts: { confirmDatabase?: string; via?: WriteVia } = {}
): Promise<{ runId: string; results: AppliedEdit[]; inTransaction: boolean }> {
  const list = validEdits(edits);
  const ctx = await contextFor(scope, environmentId, database, opts);
  if (ctx.login === "read") throw dbClientReadOnlyAccess();
  if (ctx.elevated && opts.confirmDatabase !== database) {
    throw dbClientConfirmRequired(
      database,
      list.map((_, i) => i)
    );
  }
  const session = await sessionFor(ctx);
  const runId = randomUUID();
  const results: AppliedEdit[] = [];
  let failure: StatementFailure | null = null;
  let built: BuiltEdit[] = [];
  const started = performance.now();
  await sessions().exclusive(session, async () => {
    const metas = new Map<string, EditTableMeta>();
    for (const edit of list) {
      const key = JSON.stringify([edit.table.schema, edit.table.name]);
      if (!metas.has(key)) metas.set(key, await tableMeta(session, edit.table));
    }
    built = list.map((edit) => {
      const meta = metas.get(
        JSON.stringify([edit.table.schema, edit.table.name])
      ) as EditTableMeta;
      try {
        return buildEditStatement(ctx.engine, edit, meta);
      } catch (error) {
        if (!(error instanceof GridEditError)) throw error;
        if (error.reason === "noPrimaryKey") {
          throw dbClientNoPrimaryKey(tableLabel(edit.table));
        }
        throw dbClientInvalidEdit(
          tableLabel(edit.table),
          error.reason,
          error.column
        );
      }
    });
    if (stopped(session)) {
      failure = CANCELED;
      return;
    }
    if (!session.inTransaction) await session.handle.begin();
    for (const [index, statement] of built.entries()) {
      if (stopped(session)) {
        failure = CANCELED;
        results.push({ index, sql: statement.sql, error: failure });
        break;
      }
      try {
        const result = await session.handle.run(
          statement.sql,
          statement.params,
          {
            maxRows: 1,
          }
        );
        results.push({
          index,
          sql: statement.sql,
          rowsAffected: result.rowsAffected,
        });
      } catch (error) {
        failure = failureOf(session, error);
        results.push({ index, sql: statement.sql, error: failure });
        break;
      }
    }
    if (failure === null) return;
    // A closing session rolls back and records it itself (one row).
    if (session.closed) return;
    if ((failure as StatementFailure).code === "dbClientConnectionLost") {
      await sessions().close(session, "connectionLost");
      return;
    }
    try {
      await rollbackTransaction(session);
    } catch {
      // The engine already ended it, or the connection is going.
    }
    await syncTransaction(session);
    await recordTransactionEnd(session, "error", opts.via);
  });
  const finalFailure = failure as StatementFailure | null;
  await auditRun(ctx, {
    source: "grid",
    statements: results.map((r) => r.sql),
    kinds: results.map(() => "write"),
    durationMs: Math.round(performance.now() - started),
    rowsAffected: sumAffected(
      results.map((r) => ("error" in r ? null : r.rowsAffected))
    ),
    outcome: outcomeOf(finalFailure),
    errorCode: finalFailure?.code ?? null,
    confirmed: ctx.elevated,
    via: opts.via,
  });
  return { runId, results, inTransaction: session.inTransaction };
}

async function endTransaction(
  scope: AccessScope,
  environmentId: string,
  database: string,
  commit: boolean,
  via?: WriteVia
): Promise<{ inTransaction: boolean }> {
  const ctx = await contextFor(scope, environmentId, database, { via });
  const session = await ownSession(ctx);
  if (!session?.inTransaction) throw dbClientNoTransaction();
  let failure: StatementFailure | null = null;
  await sessions().exclusive(session, async () => {
    try {
      // Postgres answers COMMIT in a failed transaction with a silent
      // ROLLBACK: say so instead of recording a commit.
      if (commit && (await pgTransactionFailed(session))) {
        failure = {
          code: "dbClientTransactionAborted",
          params: {},
        };
        await rollbackTransaction(session);
      } else if (commit) await commitTransaction(session);
      else await rollbackTransaction(session);
    } catch (error) {
      failure = failureOf(session, error);
      if (failure.code === "dbClientConnectionLost") {
        await sessions().close(session, "connectionLost");
        return;
      }
    }
    await syncTransaction(session);
    // Recorded before the call ends, so a close waiting on it sees the end
    // and doesn't record a rollback of its own.
    if (failure) {
      // A failed COMMIT ends the transaction (rolled back by the engine);
      // a closing session records its own rollback.
      if (commit && !session.inTransaction && !session.closed) {
        await recordTransactionEnd(session, "error", via);
      }
    } else if (commit) await recordTransactionCommit(session, via);
    else await recordTransactionEnd(session, "user", via);
  });
  const finalFailure = failure as StatementFailure | null;
  if (finalFailure) {
    if (finalFailure.code === "dbClientTransactionAborted") {
      throw dbClientTransactionAborted();
    }
    if (finalFailure.code === "dbClientConnectionLost") {
      throw new CodedHTTPException(
        502,
        finalFailure.code,
        "The connection to the database was closed"
      );
    }
    throw statementException(finalFailure);
  }
  return { inTransaction: session.inTransaction };
}

/** A Postgres transaction in the failed state (25P02 on any statement). */
async function pgTransactionFailed(session: DbClientSession): Promise<boolean> {
  if (session.info.engine !== "postgres") return false;
  try {
    await session.handle.run("select 1", [], { maxRows: 1 });
    return false;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "25P02") return true;
    throw error;
  }
}

/** Commits the session's open transaction (dbClientNoTransaction when none). */
export function commitFor(
  scope: AccessScope,
  environmentId: string,
  database: string,
  opts: { via?: WriteVia } = {}
): Promise<{ inTransaction: boolean }> {
  return endTransaction(scope, environmentId, database, true, opts.via);
}

/** Rolls back the session's open transaction (dbClientNoTransaction when none). */
export function rollbackFor(
  scope: AccessScope,
  environmentId: string,
  database: string,
  opts: { via?: WriteVia } = {}
): Promise<{ inTransaction: boolean }> {
  return endTransaction(scope, environmentId, database, false, opts.via);
}
