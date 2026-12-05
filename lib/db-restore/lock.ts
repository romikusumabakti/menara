import { lockConnection } from "@/lib/db";
import type { DbLocation } from "@/lib/db-restore/copies";
import { restoreLocationBusy } from "@/lib/db-restore/errors";
import type { RestoreEngine } from "@/lib/db-restore/names";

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

/**
 * Runs `fn` holding the lock of one database at one location, so a restore,
 * an undo and a delete of the same database never overlap (across workers
 * and processes). A session-level advisory lock on a Menara DB connection of
 * its own (lockConnection: outside the app pool, never idles out), so it is
 * released when `fn` ends and also when the connection or the process dies —
 * no TTL. Busy → the coded `restoreLocationBusy`, nothing waits.
 */
export async function withDatabaseLocationLock<T>(
  loc: DbLocation,
  engine: RestoreEngine,
  database: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = databaseLocationLockKey(loc, engine, database);
  const conn = lockConnection(() => {});
  try {
    const [row] = await conn<{ locked: boolean }[]>`
      select pg_try_advisory_lock(hashtextextended(${key}, 0)) as locked`;
    if (!row?.locked) throw restoreLocationBusy(database);
    try {
      return await fn();
    } finally {
      try {
        await conn`select pg_advisory_unlock(hashtextextended(${key}, 0))`;
      } catch {
        // Ending the connection below drops the lock anyway.
      }
    }
  } finally {
    await conn.end({ timeout: 0 }).catch(() => {});
  }
}
