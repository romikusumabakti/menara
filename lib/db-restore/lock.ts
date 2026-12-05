import type { DbLocation } from "@/lib/db-restore/copies";
import {
  restoreLocationBusy,
  restoreLocationLockLost,
} from "@/lib/db-restore/errors";
import type { RestoreEngine } from "@/lib/db-restore/names";
import { createSessionLocks } from "@/lib/session-lock";

/**
 * The advisory-lock key of one database at one location. The name is
 * compared as the engine compares names (SQL Server and MySQL fold case).
 * The prefix keeps it apart from setPreviousCopy's transaction lock on the
 * bare location key, which the lock holder takes while holding this one.
 */
export function databaseLocationLockKey(
  loc: DbLocation,
  engine: RestoreEngine,
  database: string
): string {
  const name = engine === "postgres" ? database : database.toLowerCase();
  return `db-restore-location|${loc.serverId}|${loc.dbLocation}|${name}`;
}

// Restores, undos and deletes run for minutes, so they get their own cap of
// lock sessions (apart from the SSH-key locks'); a run that finds none free
// within 5 s is refused like a busy location.
const locationLocks = createSessionLocks({
  sessions: 8,
  sessionWaitMs: 5_000,
  releaseTimeoutMs: 5_000,
});

/** The held lock, as the work sees it. */
export type LocationLock = {
  /** False once the lock's session is gone (the lock went with it). */
  held: () => boolean;
  /** Throws restoreLocationLockLost unless the lock is still held. */
  assertHeld: () => void;
};

/**
 * Runs `fn` holding the lock of one database at one location, so a restore,
 * an undo and a delete of the same database never overlap (across workers
 * and processes). A session-level advisory lock on a Menara DB connection of
 * its own (lib/session-lock), released when `fn` ends — within a bounded
 * time — and also when the connection or the process dies, so no TTL. Busy
 * → the coded `restoreLocationBusy`, nothing waits. `fn` must call
 * `assertHeld` right before each destructive step: a lost session means
 * another run may already hold the lock.
 */
export async function withDatabaseLocationLock<T>(
  loc: DbLocation,
  engine: RestoreEngine,
  database: string,
  fn: (lock: LocationLock) => Promise<T>
): Promise<T> {
  const key = databaseLocationLockKey(loc, engine, database);
  const lock = await locationLocks.sessionLock(
    (conn) => conn<{ locked: boolean }[]>`
      select pg_try_advisory_lock(hashtextextended(${key}, 0)) as locked`,
    (conn) => conn`select pg_advisory_unlock(hashtextextended(${key}, 0))`
  );
  if (!lock) throw restoreLocationBusy(database);
  try {
    return await fn({
      held: lock.held,
      assertHeld: () => {
        if (!lock.held()) throw restoreLocationLockLost(database);
      },
    });
  } finally {
    await lock.release();
  }
}
