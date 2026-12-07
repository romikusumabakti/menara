import { CodedHTTPException } from "@/server/errors";

// Coded failures of the DB client's connection layer. The code and params are
// the contract (the client words them from its catalog); the message is the
// English sentence for logs. None of them ever carries a password: params
// hold only engine names, addresses and ports.

export type DbClientErrorCode =
  | "dbClientForwardingDisabled"
  | "dbClientUnreachable"
  | "dbClientAuthFailed"
  | "dbClientTls"
  | "dbClientTimeout"
  | "dbClientUnsupportedRuntime"
  | "dbClientTooManySessions"
  | "dbClientConnectionLost"
  | "dbClientBusy"
  | "dbClientConfirmRequired"
  | "dbClientNoTransaction"
  | "dbClientTransactionAborted"
  | "dbClientCursorExpired"
  | "dbClientNoPrimaryKey"
  | "dbClientInvalidEdit"
  | "dbClientInvalidRead"
  | "dbClientReadOnlyAccess"
  | "dbClientWriteNeedsExecute"
  | "dbClientTransactionOpen"
  | "dbClientScriptTooLarge"
  | "dbClientPermissionDenied"
  | "dbClientStatementFailed"
  | "dbClientCancelled"
  | "dbClientStatementTimeout"
  | "dbClientRequestTooLarge"
  | "dbClientSavedQueryInvalid"
  | "dbClientSavedQueryReadOnly"
  | "dbClientSavedQueryLimit";

/** The SSH server refused the direct-tcpip channel (`open failed`, reason 1). */
export function dbClientForwardingDisabled(): CodedHTTPException {
  return new CodedHTTPException(
    502,
    "dbClientForwardingDisabled",
    "The SSH server does not allow TCP forwarding (AllowTcpForwarding), so Menara cannot reach the database"
  );
}

export function dbClientUnreachable(
  host: string,
  port: number
): CodedHTTPException {
  return new CodedHTTPException(
    502,
    "dbClientUnreachable",
    `The database at ${host}:${port} cannot be reached from the server`,
    { host, port }
  );
}

export function dbClientAuthFailed(user: string): CodedHTTPException {
  return new CodedHTTPException(
    502,
    "dbClientAuthFailed",
    `The database refused the login ${user}`,
    { user }
  );
}

export function dbClientTls(): CodedHTTPException {
  return new CodedHTTPException(
    502,
    "dbClientTls",
    "The TLS handshake with the database failed (an untrusted or invalid certificate)"
  );
}

export function dbClientTimeout(seconds: number): CodedHTTPException {
  return new CodedHTTPException(
    504,
    "dbClientTimeout",
    `The database did not answer within ${seconds} seconds`,
    { seconds }
  );
}

export function dbClientUnsupportedRuntime(
  runtime: string
): CodedHTTPException {
  return new CodedHTTPException(
    422,
    "dbClientUnsupportedRuntime",
    `The DB client cannot connect to a database run by ${runtime}`,
    { runtime }
  );
}

/**
 * The SSH server refused another session channel (OpenSSH MaxSessions,
 * default 10): too many bridged connections or commands at once.
 */
export function dbClientTooManySessions(): CodedHTTPException {
  return new CodedHTTPException(
    503,
    "dbClientTooManySessions",
    "The SSH server refused another session (MaxSessions); try again when other database sessions have closed"
  );
}

/** An open connection ended: the database or the SSH link closed it. */
export function dbClientConnectionLost(): CodedHTTPException {
  return new CodedHTTPException(
    502,
    "dbClientConnectionLost",
    "The connection to the database was closed; open the database again"
  );
}

// --- Sessions and runs (server/services/db-client) ------------------------------

/** The session already runs a statement (one at a time, spec Goal 8). */
export function dbClientBusy(): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "dbClientBusy",
    "A statement is still running in this database session; wait for it or cancel it"
  );
}

/**
 * The run holds statements that need the typed confirm: `statements` lists
 * their indexes (comma-separated) in the split script; never their text.
 */
export function dbClientConfirmRequired(
  database: string,
  statements: number[]
): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "dbClientConfirmRequired",
    `Type the database name ${database} to run ${statements.length} statement(s) that need confirmation`,
    { database, count: statements.length, statements: statements.join(",") }
  );
}

export function dbClientNoTransaction(): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "dbClientNoTransaction",
    "No transaction is open in this database session"
  );
}

/**
 * A run switched the session to another database (`USE`, SQL Server and
 * MySQL): the session is closed (any transaction rolled back, recorded) so
 * nothing more runs where the audit names the wrong database.
 */
export function dbClientDatabaseChanged(database: string): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "dbClientDatabaseChanged",
    `The run switched away from ${database}; its session was closed`,
    { database }
  );
}

/**
 * COMMIT of a Postgres transaction an earlier statement failed in: the
 * engine rolls it back instead (recorded as a rollback).
 */
export function dbClientTransactionAborted(): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "dbClientTransactionAborted",
    "A statement in this transaction failed, so it was rolled back instead of committed"
  );
}

/** The rows behind a "load more" are gone (a later run, or the session closed). */
export function dbClientCursorExpired(): CodedHTTPException {
  return new CodedHTTPException(
    410,
    "dbClientCursorExpired",
    "These results are no longer available; run the query again"
  );
}

export function dbClientNoPrimaryKey(table: string): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "dbClientNoPrimaryKey",
    `The table ${table} has no primary key, so its rows can't be edited`,
    { table }
  );
}

export function dbClientInvalidEdit(
  table: string,
  reason: string,
  column?: string
): CodedHTTPException {
  return new CodedHTTPException(
    422,
    "dbClientInvalidEdit",
    `The edit of ${table} was refused (${reason})`,
    { table, reason, ...(column === undefined ? {} : { column }) }
  );
}

/** A Data tab read the table can't answer (a name, operator or cursor). */
export function dbClientInvalidRead(
  table: string,
  reason: string,
  column?: string
): CodedHTTPException {
  return new CodedHTTPException(
    422,
    "dbClientInvalidRead",
    `The read of ${table} was refused (${reason})`,
    { table, reason, ...(column === undefined ? {} : { column }) }
  );
}

/** Grid edits on a read-only session: the grid doesn't offer them. */
export function dbClientReadOnlyAccess(): CodedHTTPException {
  return new CodedHTTPException(
    403,
    "dbClientReadOnlyAccess",
    "Your access to this database is read-only"
  );
}

/**
 * An agent's read-only query (query_database) holds statements that are
 * not reads (batch 12a Ruling 3): they run through execute_sql, whose
 * scope and approval cover writes. Indexes only, never the text.
 */
export function dbClientWriteNeedsExecute(
  statements: number[]
): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "dbClientWriteNeedsExecute",
    `query_database runs reads only: ${statements.length} statement(s) would change data, run them with execute_sql`,
    { count: statements.length, statements: statements.join(",") }
  );
}

/**
 * An agent's read-only query (query_database) can't run while its session
 * holds an open transaction (it runs as its own READ ONLY transaction,
 * batch 12a Ruling 24): end it, or query inside it with execute_sql.
 */
export function dbClientTransactionOpen(): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "dbClientTransactionOpen",
    "A transaction is open in this session: query_database can't run inside it, use execute_sql or end the transaction first"
  );
}

export function dbClientScriptTooLarge(max: number): CodedHTTPException {
  return new CodedHTTPException(
    413,
    "dbClientScriptTooLarge",
    `The script is longer than ${max} characters`,
    { max }
  );
}

/** A request body past the route's limit (`max` in KiB), before it is parsed. */
export function dbClientRequestTooLarge(maxBytes: number): CodedHTTPException {
  const max = Math.floor(maxBytes / 1024);
  return new CodedHTTPException(
    413,
    "dbClientRequestTooLarge",
    `The request is larger than ${max} KiB`,
    { max }
  );
}

// --- History and saved queries (server/services/db-client-queries) -------------

/** A saved query's name, text or database is empty or too long. */
export function dbClientSavedQueryInvalid(
  reason: "name" | "text" | "database",
  max: number
): CodedHTTPException {
  return new CodedHTTPException(
    422,
    "dbClientSavedQueryInvalid",
    `The saved query's ${reason} is empty or longer than ${max} characters`,
    { reason, max }
  );
}

/** Someone else's shared query: only its author changes it. */
export function dbClientSavedQueryReadOnly(): CodedHTTPException {
  return new CodedHTTPException(
    403,
    "dbClientSavedQueryReadOnly",
    "Only the author of this saved query can change it"
  );
}

export function dbClientSavedQueryLimit(max: number): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "dbClientSavedQueryLimit",
    `You already have ${max} saved queries in this project; delete some first`,
    { max }
  );
}

/**
 * The coded error for a failed session channel (exec): a channel-open
 * refusal (it carries a reason) is the server's session limit; anything
 * else is `fallback`, or the error itself.
 */
export function sessionError(error: unknown, fallback?: Error): Error {
  const reason = (error as { reason?: unknown } | null)?.reason;
  if (typeof reason === "number") return dbClientTooManySessions();
  return (
    fallback ?? (error instanceof Error ? error : new Error(String(error)))
  );
}

/** The ssh2 channel-open failure reason codes (RFC 4254 §5.1). */
const OPEN_ADMINISTRATIVELY_PROHIBITED = 1;

/**
 * The coded error for a failed `forwardOut` to host:port: reason 1 is the
 * server's refusal to forward at all; anything else means the address did not
 * answer.
 */
export function forwardError(
  error: unknown,
  host: string,
  port: number
): CodedHTTPException {
  const reason = (error as { reason?: unknown } | null)?.reason;
  return reason === OPEN_ADMINISTRATIVELY_PROHIBITED
    ? dbClientForwardingDisabled()
    : dbClientUnreachable(host, port);
}

export function isCodedDbClientError(
  error: unknown
): error is CodedHTTPException {
  return (
    error instanceof CodedHTTPException && error.code.startsWith("dbClient")
  );
}

/**
 * What a log line may say about an error from writing history or activity:
 * its class name and code, never its message (a database error's message
 * can carry the statement or its parameters, i.e. the script's literals).
 */
export function errorKindForLog(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number"
    ? `${error.name} (${code})`
    : error.name;
}
