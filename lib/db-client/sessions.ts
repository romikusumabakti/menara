import type { WriteVia } from "@/lib/activity";
import type { DbClientLoginKind } from "@/lib/db-client/access";
import { dbClientBusy, errorKindForLog } from "@/lib/db-client/errors";
import type { DbHandle } from "@/lib/db-client/handle";
import { TX_IDLE_MS } from "@/lib/db-client/limits";
import type { DatabaseType } from "@/lib/services";

// The DB client's sessions (spec Goal 8): one per user, environment and
// database, living in this app process; an agent's are its own (batch 12a
// Goal 5b: one per MCP client or Assistant conversation, `agent`), so an
// agent never runs inside a transaction the person left open in the UI, nor
// the person inside an agent's. A session holds one driver
// connection (and its SSH lease) and whatever the engine keeps with it: an
// open transaction, temp tables, session settings. An app restart drops
// them all; the engine rolls back what was open when its connection ends.
//
// - One statement at a time: `exclusive` refuses a second caller with
//   dbClientBusy (two browser tabs of one user share the session).
// - An open transaction (a grid edit's, or one the user began in SQL) is
//   rolled back after `txIdleMs` without activity (5 minutes); a session is
//   closed after `sessionIdleMs` (15 minutes), rolling back first. Activity
//   (any exclusive call) resets both clocks; neither fires while a
//   statement runs. Each rollback the user didn't ask for is reported to
//   `onTransactionEnded` (the service writes the activity row).
// - A session whose connection was lost is dropped at once; the next open
//   makes a new one.
// - A session whose login no longer matches the caller's access (a role or
//   environment kind changed) is replaced on the next open.
// - Closing a session that runs a statement (a forced close: the statement
//   was cancelled) waits for it to settle (`closeWaitMs`, then the
//   connection is closed under it), so the engine's outcome decides the
//   one transaction row: a COMMIT that went through is the commit, else the
//   close rolls back and records it. Loops over statements stop at a closed
//   or cancelled session.
// - An open whose caller's view went stale while connecting (`stale`: the
//   environment's sessions were closed meanwhile) closes the new session
//   and fails with SessionClosedWhileOpening.

export { TX_IDLE_MS };
export const SESSION_IDLE_MS = 15 * 60_000;
export const CLOSE_WAIT_MS = 5_000;

/** The session was closed while it opened (see `open`'s `stale`). */
export class SessionClosedWhileOpening extends Error {
  constructor() {
    super("The DB client session was closed while it opened");
    this.name = "SessionClosedWhileOpening";
  }
}

export type SessionInfo = {
  userId: string;
  environmentId: string;
  database: string;
  // For activity rows written without a request (idle rollback).
  environmentName: string;
  projectId: string;
  engine: DatabaseType;
  login: DbClientLoginKind;
  // The database login the session connects as: a session of another
  // login (access turned off and on, a new role) is not reused.
  loginUser: string;
  // An agent's session: its binding (agentSessionTag) and the channel its
  // activity rows name when no call is under way (an idle rollback).
  agent?: { tag: string; via: WriteVia };
};

export type SessionKey = Pick<
  SessionInfo,
  "userId" | "environmentId" | "database" | "agent"
>;

export type OpenedConnection = { handle: DbHandle; release(): void };

export type TransactionEndReason =
  | "user"
  | "idle"
  | "sessionClosed"
  | "error"
  | "connectionLost";

/** Rows of a result past its first page, kept for "load more". */
export type BufferedResult = {
  id: string;
  rows: unknown[][];
  // Index of the next row to hand out.
  next: number;
  // [row, column] of cells cut at the cell limit, rows counted from 0 of
  // the whole result.
  truncatedCells: [number, number][];
  bytes: number;
};

export class DbClientSession {
  busy = false;
  closed = false;
  // A cancel was asked for the running statement.
  cancelRequested = false;
  // The engine reported an open transaction the handle didn't begin
  // (BEGIN typed in SQL), as of the last probe.
  engineTx = false;
  readonly cursors = new Map<string, BufferedResult>();
  txTimer: ReturnType<typeof setTimeout> | null = null;
  idleTimer: ReturnType<typeof setTimeout> | null = null;
  // When the user last did something here (an idle rollback is not that).
  lastActivity = Date.now();
  // The running exclusive call, settled when it ends (a close waits on it).
  running: Promise<void> | null = null;
  // Transaction ends recorded (commit or rollback rows): a close records
  // its rollback only when the running call didn't record an end itself.
  txEndsRecorded = 0;

  constructor(
    readonly key: string,
    readonly info: SessionInfo,
    readonly handle: DbHandle,
    readonly release: () => void
  ) {}

  get inTransaction(): boolean {
    return this.handle.inTransaction || this.engineTx;
  }
}

export function sessionKey(key: SessionKey): string {
  const base = `${key.userId}|${key.environmentId}|${key.database}`;
  return key.agent ? `${base}|${key.agent.tag}` : base;
}

/**
 * The binding an agent's sessions are keyed by: `agent:<channel>:<id>`,
 * the MCP client id or the Assistant conversation id.
 */
export function agentSessionTag(via: WriteVia): string {
  const id = via.channel === "mcp" ? via.clientId : via.conversationId;
  // Never one session for every client or chat without an id.
  if (!id) throw new Error("An agent's DB client session needs its binding");
  return `agent:${via.channel}:${id}`;
}

// --- Engine statements for the session's transaction --------------------------------

// SQL Server and MySQL report it in a variable. Postgres has none
// (timestamps don't tell on the extended protocol, where Parse and Execute
// each restamp the statement): a SAVEPOINT succeeds only inside a
// transaction block (released again at once), fails with 25P01 outside one
// and with 25P02 in a failed one.
const PROBE_SQL: Record<"mssql" | "mysql", string> = {
  mssql: "SELECT @@TRANCOUNT",
  mysql: "SELECT @@in_transaction",
};
const PG_PROBE_SAVEPOINT = "menara_db_client_probe";
const ROLLBACK_SQL: Record<DatabaseType, string> = {
  postgres: "rollback",
  mssql: "WHILE @@TRANCOUNT > 0 ROLLBACK TRANSACTION",
  mysql: "ROLLBACK",
};
const COMMIT_SQL: Record<DatabaseType, string> = {
  postgres: "commit",
  mssql: "WHILE @@TRANCOUNT > 0 COMMIT TRANSACTION",
  mysql: "COMMIT",
};

const truthy = (v: unknown) =>
  v === true || v === "t" || v === "true" || (v !== null && Number(v) > 0);

/**
 * Whether the engine holds an open transaction on the session's connection.
 * A Postgres transaction in the failed state refuses the probe (25P02): it
 * is open, waiting for ROLLBACK.
 */
export async function probeTransaction(
  session: Pick<DbClientSession, "info" | "handle">
): Promise<boolean> {
  const engine = session.info.engine;
  if (engine !== "postgres") {
    const result = await session.handle.run(PROBE_SQL[engine], [], {
      maxRows: 1,
    });
    return truthy(result.rows[0]?.[0]);
  }
  try {
    await session.handle.run(`savepoint ${PG_PROBE_SAVEPOINT}`);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "25P01") return false;
    if (code === "25P02") return true;
    throw error;
  }
  await session.handle.run(`release savepoint ${PG_PROBE_SAVEPOINT}`);
  return true;
}

/** Rolls back whatever is open: the handle's transaction or the engine's. */
export async function rollbackTransaction(
  session: DbClientSession
): Promise<void> {
  try {
    if (session.handle.inTransaction) await session.handle.rollback();
    else await session.handle.run(ROLLBACK_SQL[session.info.engine]);
  } finally {
    session.engineTx = false;
  }
}

export async function commitTransaction(
  session: DbClientSession
): Promise<void> {
  try {
    if (session.handle.inTransaction) await session.handle.commit();
    else await session.handle.run(COMMIT_SQL[session.info.engine]);
  } finally {
    session.engineTx = false;
  }
}

// --- The registry ------------------------------------------------------------------

export type SessionRegistry = {
  get(key: SessionKey): DbClientSession | undefined;
  /**
   * The session for `info`'s key, opened with `connect` when there is none
   * (or its login differs: the old one is closed first, dbClientBusy while
   * it runs a statement). Concurrent opens share one connection.
   */
  open(
    info: SessionInfo,
    connect: () => Promise<OpenedConnection>,
    // True once the caller's checks no longer hold (its environment's
    // sessions were closed since): the open fails with
    // SessionClosedWhileOpening, closing a session it made.
    stale?: () => boolean
  ): Promise<DbClientSession>;
  /** Runs `fn` as the session's one running statement (else dbClientBusy). */
  exclusive<T>(session: DbClientSession, fn: () => Promise<T>): Promise<T>;
  /**
   * Closes the session, rolling back (recorded) what it holds. It waits for
   * the running call first; `wait: false` from inside that call itself.
   */
  close(
    session: DbClientSession,
    reason: TransactionEndReason,
    wait?: boolean
  ): Promise<void>;
  closeAll(): Promise<void>;
  /** Every open session (closing them, e.g. when access is turned off). */
  list(): DbClientSession[];
};

/** Whether `session` connects as the login `info` asks for. */
export function sameLogin(
  a: Pick<SessionInfo, "login" | "loginUser">,
  b: Pick<SessionInfo, "login" | "loginUser">
): boolean {
  return a.login === b.login && a.loginUser === b.loginUser;
}

type Entry =
  | { session: DbClientSession; opening?: undefined }
  | {
      session?: undefined;
      opening: Promise<DbClientSession>;
      login: DbClientLoginKind;
    };

export function createSessionRegistry(opts: {
  timings?: Partial<{
    txIdleMs: number;
    sessionIdleMs: number;
    closeWaitMs: number;
  }>;
  onTransactionEnded?: (
    session: DbClientSession,
    reason: TransactionEndReason
  ) => void | Promise<void>;
}): SessionRegistry {
  const txIdleMs = opts.timings?.txIdleMs ?? TX_IDLE_MS;
  const sessionIdleMs = opts.timings?.sessionIdleMs ?? SESSION_IDLE_MS;
  const closeWaitMs = opts.timings?.closeWaitMs ?? CLOSE_WAIT_MS;
  const entries = new Map<string, Entry>();

  const ended = async (
    session: DbClientSession,
    reason: TransactionEndReason
  ) => {
    try {
      await opts.onTransactionEnded?.(session, reason);
    } catch (error) {
      console.error(
        `Recording a DB client rollback failed: ${errorKindForLog(error)}`
      );
    }
  };

  const clearTimers = (session: DbClientSession) => {
    if (session.txTimer) clearTimeout(session.txTimer);
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.txTimer = null;
    session.idleTimer = null;
  };

  const arm = (session: DbClientSession) => {
    clearTimers(session);
    if (session.closed) return;
    const idleLeft = Math.max(
      0,
      session.lastActivity + sessionIdleMs - Date.now()
    );
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      if (session.busy) return arm(session);
      void close(session, "sessionClosed");
    }, idleLeft);
    session.idleTimer.unref?.();
    if (!session.inTransaction) return;
    session.txTimer = setTimeout(() => {
      session.txTimer = null;
      if (session.busy || session.closed || !session.inTransaction) return;
      void guarded(
        session,
        async () => {
          await rollbackTransaction(session);
          await ended(session, "idle");
        },
        false
      ).catch((error: unknown) => {
        console.error(
          "Rolling back an idle DB client transaction failed:",
          error
        );
      });
    }, txIdleMs);
    session.txTimer.unref?.();
  };

  /** Whether `running` settled within closeWaitMs. */
  const settles = (running: Promise<void>) =>
    new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), closeWaitMs);
      timer.unref?.();
      void running.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });

  async function close(
    session: DbClientSession,
    reason: TransactionEndReason,
    wait = true
  ): Promise<void> {
    if (session.closed) return;
    session.closed = true;
    clearTimers(session);
    if (entries.get(session.key)?.session === session) {
      entries.delete(session.key);
    }
    session.cursors.clear();
    if (reason === "connectionLost") {
      if (session.inTransaction) await ended(session, "connectionLost");
      await session.handle.close().catch(() => {});
      session.release();
      return;
    }
    const wasOpen = session.inTransaction;
    const endsBefore = session.txEndsRecorded;
    const running = wait ? session.running : null;
    if (running) {
      // The running call stops at its next statement (closed); a statement
      // that doesn't answer is cut off by closing the connection.
      if (!(await settles(running))) {
        await session.handle.close().catch(() => {});
        await settles(running);
      }
    }
    // The running call recorded the transaction's end (a COMMIT or the
    // user's ROLLBACK went through): nothing is left to roll back.
    const endedMeanwhile = session.txEndsRecorded !== endsBefore;
    let open = session.inTransaction;
    if (running) {
      try {
        open = await probeTransaction(session);
      } catch {
        open = session.inTransaction || (wasOpen && !endedMeanwhile);
      }
    }
    if (open) {
      try {
        await rollbackTransaction(session);
      } catch {
        // Closing the connection ends the transaction on the engine anyway.
      }
      await ended(session, reason);
    }
    await session.handle.close().catch(() => {});
    session.release();
  }

  const exclusive = <T>(session: DbClientSession, fn: () => Promise<T>) =>
    guarded(session, fn, true);

  async function guarded<T>(
    session: DbClientSession,
    fn: () => Promise<T>,
    activity: boolean
  ): Promise<T> {
    if (session.busy) throw dbClientBusy();
    session.busy = true;
    clearTimers(session);
    let settle = () => {};
    session.running = new Promise<void>((resolve) => {
      settle = resolve;
    });
    try {
      return await fn();
    } catch (error) {
      if (
        (error as { code?: unknown } | null)?.code === "dbClientConnectionLost"
      ) {
        session.busy = false;
        await close(session, "connectionLost");
      }
      throw error;
    } finally {
      session.busy = false;
      session.cancelRequested = false;
      session.running = null;
      settle();
      if (activity) session.lastActivity = Date.now();
      arm(session);
    }
  }

  async function open(
    info: SessionInfo,
    connect: () => Promise<OpenedConnection>,
    stale?: () => boolean
  ): Promise<DbClientSession> {
    if (stale?.()) throw new SessionClosedWhileOpening();
    const key = sessionKey(info);
    const entry = entries.get(key);
    if (entry?.opening) {
      const opened = await entry.opening;
      if (stale?.()) throw new SessionClosedWhileOpening();
      if (sameLogin(opened.info, info) && !opened.closed) return opened;
      return open(info, connect, stale);
    }
    if (entry?.session) {
      if (sameLogin(entry.session.info, info)) return entry.session;
      if (entry.session.busy) throw dbClientBusy();
      await close(entry.session, "sessionClosed");
      return open(info, connect, stale);
    }
    const opening = connect().then(async (connection) => {
      const session = new DbClientSession(
        key,
        info,
        connection.handle,
        connection.release
      );
      if (stale?.()) {
        await close(session, "sessionClosed");
        throw new SessionClosedWhileOpening();
      }
      entries.set(key, { session });
      arm(session);
      return session;
    });
    entries.set(key, { opening, login: info.login });
    try {
      return await opening;
    } catch (error) {
      if (entries.get(key)?.opening === opening) entries.delete(key);
      throw error;
    }
  }

  return {
    get(key) {
      return entries.get(sessionKey(key))?.session;
    },
    open,
    exclusive,
    close,
    list() {
      return [...entries.values()].flatMap((e) =>
        e.session ? [e.session] : []
      );
    },
    async closeAll() {
      const sessions = [...entries.values()].flatMap((e) =>
        e.session ? [e.session] : []
      );
      await Promise.all(sessions.map((s) => close(s, "sessionClosed", false)));
      entries.clear();
    },
  };
}
