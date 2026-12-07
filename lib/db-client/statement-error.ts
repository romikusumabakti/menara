import { redactEngineError } from "@/lib/assistant-db/redact";
import { isCodedDbClientError } from "@/lib/db-client/errors";
import type { DatabaseType } from "@/lib/services";
import { CodedHTTPException } from "@/server/errors";

// A statement's failure as the DB client reports it: a code plus params,
// never the engine's raw text. The engine's message goes along with its
// quoted parts and DETAIL lines removed (redactEngineError: they echo row
// values), so no literal leaves the server.
//
// - dbClientPermissionDenied: the login lacks the right (Postgres 42501,
//   25006 read-only transaction; MySQL access-denied errors; SQL Server
//   permission and read-only errors). This is how a read session's write,
//   or a data session's DDL, ends: the engine refuses.
// - dbClientCancelled: the user's cancel ended it.
// - dbClientStatementTimeout: the session's statement timeout ended it.
// - dbClientStatementFailed: any other engine error.
// Connection-layer failures keep their own codes (dbClientConnectionLost, …).

export type StatementFailure = {
  code: string;
  params: Record<string, string | number>;
};

const PG_PERMISSION = new Set(["42501", "25006"]);
const MYSQL_PERMISSION = new Set([
  1044, // ER_DBACCESS_DENIED_ERROR
  1045, // ER_ACCESS_DENIED_ERROR
  1142, // ER_TABLEACCESS_DENIED_ERROR
  1143, // ER_COLUMNACCESS_DENIED_ERROR
  1227, // ER_SPECIFIC_ACCESS_DENIED_ERROR
  1370, // ER_PROCACCESS_DENIED_ERROR
  1290, // ER_OPTION_PREVENTS_STATEMENT (read_only)
  1792, // ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION
]);
const MSSQL_PERMISSION = new Set([
  229, // The %ls permission was denied on the object
  230, // … on the column
  262, // %ls permission denied in database
  297, // The user does not have permission to perform this action
  300, // %ls permission was denied on object
  916, // The server principal is not able to access the database
  3906, // Failed to update database because it is read-only
  15247, // User does not have permission to perform this action
]);
const MYSQL_INTERRUPTED = 1317;
// MySQL max_execution_time; MariaDB max_statement_time.
const MYSQL_TIMEOUT = new Set([3024, 1969]);
const MAX_MESSAGE = 500;

type EngineError = {
  code?: unknown;
  errno?: unknown;
  number?: unknown;
  message?: unknown;
  position?: unknown;
  originalError?: { info?: { number?: unknown } };
};

export function statementFailure(
  engine: DatabaseType,
  error: unknown,
  ctx: { cancelRequested: boolean; timeoutSeconds: number | null }
): StatementFailure {
  if (isCodedDbClientError(error)) {
    return { code: error.code, params: { ...(error.params ?? {}) } };
  }
  const e = (error ?? {}) as EngineError;
  const code = typeof e.code === "string" ? e.code : "";
  const message = String(e.message ?? error);
  const timeout = () => ({
    code: "dbClientStatementTimeout",
    params: { seconds: ctx.timeoutSeconds ?? 0 },
  });
  const cancelled = { code: "dbClientCancelled", params: {} };

  let engineCode = code;
  let permission = false;
  if (engine === "postgres") {
    if (code === "57014") {
      if (/statement timeout/i.test(message)) return timeout();
      if (ctx.cancelRequested || /user request/i.test(message)) {
        return cancelled;
      }
    }
    permission = PG_PERMISSION.has(code);
  } else if (engine === "mysql") {
    const errno = Number(e.errno);
    if (errno === MYSQL_INTERRUPTED && ctx.cancelRequested) return cancelled;
    if (MYSQL_TIMEOUT.has(errno)) return timeout();
    permission = MYSQL_PERMISSION.has(errno);
    engineCode = code || String(errno);
  } else {
    if (code === "ECANCEL") return cancelled;
    if (code === "ETIMEOUT" && ctx.timeoutSeconds !== null) return timeout();
    const number = Number(e.number ?? e.originalError?.info?.number);
    permission = MSSQL_PERMISSION.has(number);
    if (Number.isFinite(number) && number > 0) engineCode = String(number);
  }
  const redacted = redactEngineError(withoutKeyValues(message));
  const params: Record<string, string | number> = {
    engineCode,
    message:
      redacted.length > MAX_MESSAGE
        ? `${redacted.slice(0, MAX_MESSAGE)}…`
        : redacted,
  };
  const position = Number(e.position);
  if (engine === "postgres" && Number.isInteger(position) && position > 0) {
    params.position = position;
  }
  return {
    code: permission ? "dbClientPermissionDenied" : "dbClientStatementFailed",
    params,
  };
}

/**
 * SQL Server's unique-key errors (2627, 2601) end with "The duplicate key
 * value is (…)": the row's values, unquoted, so redactEngineError keeps
 * them. They go before it runs.
 */
function withoutKeyValues(message: string): string {
  return message.replace(/(duplicate key value is )\(.*\)/gis, "$1(?)");
}

const STATUS: Record<string, 403 | 409 | 422 | 504> = {
  dbClientPermissionDenied: 403,
  dbClientCancelled: 409,
  dbClientStatementTimeout: 504,
};

/** The failure as a thrown coded error (catalog reads, grid edits, commit). */
export function statementException(
  failure: StatementFailure
): CodedHTTPException {
  return new CodedHTTPException(
    STATUS[failure.code] ?? 422,
    failure.code,
    String(failure.params.message ?? failure.code),
    failure.params
  );
}
