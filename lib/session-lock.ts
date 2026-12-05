import { lockConnection } from "@/lib/db";

// Session-level Postgres advisory locks held for a whole run, each on a
// connection of its own (lockConnection: outside the app pool, never idles
// out), so a crashed process releases its locks with its connection.

export type LockConnection = ReturnType<typeof lockConnection>;

/** A held lock: its release, and whether its session is still alive. */
export type HeldSessionLock = {
  release: () => Promise<void>;
  /** False once the lock's connection closed: the lock went with it. */
  held: () => boolean;
};

function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * A family of session locks sharing a cap on open lock sessions: at most
 * `sessions` connections at once next to the app's pool; a lock that finds
 * none free waits `sessionWaitMs`, then is refused like a held lock. A
 * release waits at most `releaseTimeoutMs` for its unlock before it ends the
 * session anyway.
 */
export function createSessionLocks(opts: {
  sessions: number;
  sessionWaitMs: number;
  releaseTimeoutMs: number;
}) {
  const open = { count: 0, waiting: [] as (() => void)[] };

  function takeLockSession(): Promise<boolean> {
    if (open.count < opts.sessions) {
      open.count += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const grant = () => {
        clearTimeout(timer);
        open.count += 1;
        resolve(true);
      };
      const timer = setTimeout(() => {
        open.waiting.splice(open.waiting.indexOf(grant), 1);
        resolve(false);
      }, opts.sessionWaitMs);
      open.waiting.push(grant);
    });
  }

  function freeLockSession() {
    open.count -= 1;
    open.waiting.shift()?.();
  }

  /**
   * A session-level advisory lock on a connection of its own held for the
   * run. Resolves to the held lock, or to null when another session holds it
   * or no lock session frees up in time. A connection whose lock or unlock
   * query failed is never asked anything again (the reply may be what was
   * lost, and postgres.js can hang on a dead one): it is ended, which drops
   * every lock its session held. One already closed is ended without a
   * query: its locks went with the session.
   */
  async function sessionLock(
    take: (conn: LockConnection) => Promise<{ locked: boolean }[]>,
    drop: (conn: LockConnection) => Promise<unknown>
  ): Promise<HeldSessionLock | null> {
    if (!(await takeLockSession())) return null;
    let closed = false;
    let conn: LockConnection;
    try {
      conn = lockConnection(() => {
        closed = true;
      });
    } catch (error) {
      freeLockSession();
      throw error;
    }
    let ended: Promise<void> | undefined;
    const end = () => {
      ended ??= conn
        .end({ timeout: 0 })
        .catch(() => {})
        .finally(freeLockSession);
      return ended;
    };
    try {
      const [row] = await take(conn);
      if (!row?.locked) {
        await end();
        return null;
      }
    } catch (error) {
      await end();
      throw error;
    }
    return {
      held: () => !closed && ended === undefined,
      release: async () => {
        if (ended) return ended;
        try {
          if (!closed) {
            await within(drop(conn), opts.releaseTimeoutMs, "lock release");
          }
        } finally {
          await end();
        }
      },
    };
  }

  return { sessionLock };
}
