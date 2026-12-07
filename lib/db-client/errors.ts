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
  | "dbClientConnectionLost";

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
