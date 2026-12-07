import type { Client } from "ssh2";
import {
  dbClientAuthFailed,
  dbClientConnectionLost,
  dbClientTimeout,
  dbClientTls,
  dbClientUnreachable,
  isCodedDbClientError,
} from "@/lib/db-client/errors";
import { openMssql } from "@/lib/db-client/handle-mssql";
import { openMysql } from "@/lib/db-client/handle-mysql";
import { openPostgres } from "@/lib/db-client/handle-postgres";
import type {
  ColumnMeta,
  DbCredentials,
  EngineConnection,
} from "@/lib/db-client/pager";
import type { DbTarget } from "@/lib/db-client/target";

export type { ColumnMeta, DbCredentials } from "@/lib/db-client/pager";

// One live connection to an environment database, held by a DB client
// session. Each engine (handle-postgres.ts, handle-mssql.ts,
// handle-mysql.ts) gets its socket from the target (a direct-tcpip channel or
// the exec bridge) on the shared SSH client. Bun.sql is not used: no socket
// option, and for MySQL no working cancel.
//
// Rows come back as arrays in column order, from a statement's FIRST result
// set only (`moreResultSets` says others were produced). They are read in
// pages and stop at `maxRows` (`truncated` says more were there), so a huge
// result never sits in memory. Query errors are the engine's own (callers
// code them); connect failures and a connection that ended are coded
// (lib/db-client/errors): once the session's socket closed, every later call
// refuses with dbClientConnectionLost instead of reconnecting silently (the
// transaction and session state are gone).

export type RunResult = {
  columns: ColumnMeta[];
  rows: unknown[][];
  // Rows changed by a statement without a result set; null when it returned rows.
  rowsAffected: number | null;
  truncated: boolean;
  moreResultSets: boolean;
  durationMs: number;
};

export type RunSummary = {
  columns: ColumnMeta[];
  // Rows handed to onRows.
  rowCount: number;
  rowsAffected: number | null;
  truncated: boolean;
  moreResultSets: boolean;
  durationMs: number;
};

export type DbHandle = {
  run(
    sql: string,
    params?: unknown[],
    opts?: { maxRows: number }
  ): Promise<RunResult>;
  stream(
    sql: string,
    onRows: (rows: unknown[][], columns: ColumnMeta[]) => void,
    opts: { pageSize: number; maxRows: number }
  ): Promise<RunSummary>;
  cancel(): Promise<void>;
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  readonly inTransaction: boolean;
  close(): Promise<void>;
};

export const DEFAULT_MAX_ROWS = 1_000;
const RUN_PAGE_SIZE = 500;
const CONNECT_TIMEOUT_MS = 15_000;

export async function openDbHandle(
  target: DbTarget,
  creds: DbCredentials,
  ssh: Client,
  // statementTimeoutMs: SQL Server's request timeout (the other engines get
  // theirs as a session setting from the DB client session).
  opts: { connectTimeoutMs?: number; statementTimeoutMs?: number } = {}
): Promise<DbHandle> {
  const timeoutMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const connection = await withTimeout(
    target.engine === "postgres"
      ? openPostgres(target, creds, ssh, timeoutMs)
      : target.engine === "mssql"
        ? openMssql(target, creds, ssh, timeoutMs, {
            requestTimeoutMs: opts.statementTimeoutMs ?? 0,
          })
        : openMysql(target, creds, ssh, timeoutMs),
    timeoutMs
  ).catch((error: unknown) => {
    throw connectFailure(error, target, creds.user, timeoutMs);
  });
  return wrap(connection);
}

// Driver errors that mean the connection itself ended.
const LOST_CODES = new Set([
  // postgres.js; Postgres admin_shutdown, crash_shutdown, cannot_connect_now.
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "57P01",
  "57P02",
  "57P03",
  // mssql / tedious.
  "ECONNCLOSED",
  "ESOCKET",
  // mysql2.
  "PROTOCOL_CONNECTION_LOST",
  "ER_SERVER_SHUTDOWN",
  "ECONNRESET",
  "EPIPE",
]);

function wrap(connection: EngineConnection): DbHandle {
  // Every call on a connection whose socket closed is refused, and an error
  // that ended it is reported as such.
  const guarded = async <T>(call: () => Promise<T>): Promise<T> => {
    if (connection.lost()) throw dbClientConnectionLost();
    try {
      return await call();
    } catch (error) {
      const code = String((error as { code?: unknown } | null)?.code ?? "");
      if (connection.lost() || LOST_CODES.has(code)) {
        throw dbClientConnectionLost();
      }
      throw error;
    }
  };
  return {
    run: (sql, params = [], opts = { maxRows: DEFAULT_MAX_ROWS }) =>
      guarded(async () => {
        const started = performance.now();
        const rows: unknown[][] = [];
        const result = await connection.exec(sql, params, {
          pageSize: Math.min(RUN_PAGE_SIZE, Math.max(1, opts.maxRows)),
          maxRows: opts.maxRows,
          onRows: (page) => {
            for (const row of page) rows.push(row);
          },
        });
        return {
          columns: result.columns,
          rows,
          rowsAffected: result.rowsAffected,
          truncated: result.truncated,
          moreResultSets: result.moreResultSets,
          durationMs: Math.round(performance.now() - started),
        };
      }),
    stream: (sql, onRows, opts) =>
      guarded(async () => {
        const started = performance.now();
        const result = await connection.exec(sql, [], {
          ...opts,
          onRows,
          describeFirst: true,
        });
        return {
          ...result,
          durationMs: Math.round(performance.now() - started),
        };
      }),
    cancel: () => connection.cancel(),
    begin: () => guarded(() => connection.begin()),
    commit: () => guarded(() => connection.commit()),
    rollback: () => guarded(() => connection.rollback()),
    get inTransaction() {
      return !connection.lost() && connection.inTransaction();
    },
    close: () => connection.close(),
  };
}

// --- Failures --------------------------------------------------------------------

class ConnectTimeout extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ConnectTimeout()), ms);
  });
  // A connection that opens after the timeout is closed again.
  promise.then(
    (connection) => {
      if (timedOut) (connection as EngineConnection).close?.().catch(() => {});
    },
    () => {}
  );
  return Promise.race([promise, timeout]).then(
    (value) => {
      clearTimeout(timer);
      return value;
    },
    (error: unknown) => {
      clearTimeout(timer);
      if (error instanceof ConnectTimeout) timedOut = true;
      throw error;
    }
  );
}

const AUTH_CODES = new Set([
  // Postgres: invalid_password, invalid_authorization_specification.
  "28P01",
  "28000",
  // SQL Server.
  "ELOGIN",
  // MySQL/MariaDB: access denied (user, database).
  "ER_ACCESS_DENIED_ERROR",
  "ER_DBACCESS_DENIED_ERROR",
  "ER_ACCESS_DENIED_NO_PASSWORD_ERROR",
]);
const TIMEOUT_CODES = new Set([
  "CONNECT_TIMEOUT",
  "ETIMEOUT",
  "ETIMEDOUT",
  "PROTOCOL_SEQUENCE_TIMEOUT",
]);

/**
 * The coded error for a connection that did not open. The driver's own
 * message is never passed on: it can echo connection settings.
 */
function connectFailure(
  error: unknown,
  target: DbTarget,
  user: string,
  timeoutMs: number
): Error {
  if (isCodedDbClientError(error)) return error;
  const seconds = Math.round(timeoutMs / 1000);
  if (error instanceof ConnectTimeout) return dbClientTimeout(seconds);
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  const message = String(
    (error as { message?: unknown } | null)?.message ?? ""
  );
  if (AUTH_CODES.has(code)) return dbClientAuthFailed(user);
  if (TIMEOUT_CODES.has(code)) return dbClientTimeout(seconds);
  if (
    code === "HANDSHAKE_SSL_ERROR" ||
    /certificate|\bssl\b|\btls\b|handshake/i.test(message)
  ) {
    return dbClientTls();
  }
  const via = target.via;
  return via.kind === "tunnel"
    ? dbClientUnreachable(via.host, via.port)
    : dbClientUnreachable(via.container, via.port);
}
