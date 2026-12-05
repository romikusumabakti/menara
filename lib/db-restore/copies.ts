import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type DatabasePreviousCopy,
  databasePreviousCopies,
} from "@/lib/db/schema";
import { restoreLocationUnknown } from "@/lib/db-restore/errors";

/**
 * Where a database physically lives, independent of the environment that
 * points at it: the server plus `service:<serviceName>` for a dedicated
 * database or `binding:<databaseHostId>` for one on a shared database host.
 */
export type DbLocation = { serverId: string; dbLocation: string };

/** The fields of a db service row that pin down its location. */
export type DbLocationSource = {
  serverId: string;
  serviceName: string;
  dbKind: "shared" | "container" | "external" | null;
  databaseHostId: string | null;
};

/**
 * The location of a db service. Environments sharing a database host resolve
 * to the same location (the host id), dedicated ones to their service name on
 * the server. A "shared" service without a host id is broken data and throws
 * rather than falling back to a location other databases could collide on.
 */
export function dbLocationOf(service: DbLocationSource): DbLocation {
  if (service.dbKind === "shared") {
    if (!service.databaseHostId) throw restoreLocationUnknown();
    return {
      serverId: service.serverId,
      dbLocation: `binding:${service.databaseHostId}`,
    };
  }
  return {
    serverId: service.serverId,
    dbLocation: `service:${service.serviceName}`,
  };
}

export type PreviousCopyInput = Pick<
  DatabasePreviousCopy,
  | "mechanism"
  | "copyName"
  | "copyFolder"
  | "sizeBytes"
  | "sourceBackup"
  | "runId"
  | "restoredBy"
>;

function at(loc: DbLocation, database: string) {
  return and(
    eq(databasePreviousCopies.serverId, loc.serverId),
    eq(databasePreviousCopies.dbLocation, loc.dbLocation),
    eq(databasePreviousCopies.database, database)
  );
}

export async function getPreviousCopy(
  loc: DbLocation,
  database: string
): Promise<DatabasePreviousCopy | null> {
  const [row] = await db
    .select()
    .from(databasePreviousCopies)
    .where(at(loc, database))
    .limit(1);
  return row ?? null;
}

/**
 * The safety-dump files the bookkeeping records at a location (mechanism
 * `dump`), with the folder each was written to: files in a backup folder
 * that are previous copies, not backups.
 */
export async function recordedDumpCopies(
  loc: DbLocation
): Promise<{ copyName: string; copyFolder: string | null }[]> {
  return await db
    .select({
      copyName: databasePreviousCopies.copyName,
      copyFolder: databasePreviousCopies.copyFolder,
    })
    .from(databasePreviousCopies)
    .where(
      and(
        eq(databasePreviousCopies.serverId, loc.serverId),
        eq(databasePreviousCopies.dbLocation, loc.dbLocation),
        eq(databasePreviousCopies.mechanism, "dump")
      )
    );
}

/**
 * Where a safety-dump copy is, for restoring it (Undo): the recorded folder
 * and file name. Null for a swap copy, or a dump row without a folder.
 */
export function previousCopySource(
  row: Pick<DatabasePreviousCopy, "mechanism" | "copyName" | "copyFolder">
): { folder: string; filename: string } | null {
  if (row.mechanism !== "dump" || !row.copyFolder) return null;
  return { folder: row.copyFolder, filename: row.copyName };
}

/**
 * Record the previous copy of a database, replacing the one already there.
 * Returns the replaced row (null when there was none) so the caller can drop
 * the old copy it no longer tracks.
 */
export async function setPreviousCopy(
  loc: DbLocation,
  database: string,
  input: PreviousCopyInput
): Promise<DatabasePreviousCopy | null> {
  return await db.transaction(async (tx) => {
    // The row may not exist yet, so there is nothing for FOR UPDATE to lock:
    // serialize writers of the same key, or two first restores both read
    // "none" and one copy is orphaned.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`${loc.serverId}|${loc.dbLocation}|${database}`}, 0))`
    );
    const [replaced] = await tx
      .select()
      .from(databasePreviousCopies)
      .where(at(loc, database))
      .for("update");
    await tx
      .insert(databasePreviousCopies)
      .values({ ...loc, database, ...input })
      .onConflictDoUpdate({
        target: [
          databasePreviousCopies.serverId,
          databasePreviousCopies.dbLocation,
          databasePreviousCopies.database,
        ],
        set: { ...input, createdAt: new Date() },
      });
    return replaced ?? null;
  });
}

export async function deletePreviousCopy(
  loc: DbLocation,
  database: string
): Promise<void> {
  await db.delete(databasePreviousCopies).where(at(loc, database));
}

/** Follow a database that was renamed: its copy now belongs to `to`. */
export async function renamePreviousCopyDatabase(
  loc: DbLocation,
  from: string,
  to: string,
  newCopyName: string
): Promise<void> {
  await db
    .update(databasePreviousCopies)
    .set({ database: to, copyName: newCopyName })
    .where(at(loc, from));
}

/** A database handle or the transaction of a caller that is already in one. */
type Executor = Pick<typeof db, "update">;

/**
 * Move every copy of one location to another on the same server, for a
 * dedicated service that was renamed (its location carries the service name).
 * A copy whose database already has a row at the new location is left where
 * it is rather than overwriting that row. Returns how many rows moved.
 */
export async function relocatePreviousCopies(
  from: DbLocation,
  to: DbLocation,
  executor: Executor = db
): Promise<number> {
  if (from.serverId !== to.serverId || from.dbLocation === to.dbLocation) {
    return 0;
  }
  const moved = await executor
    .update(databasePreviousCopies)
    .set({ dbLocation: to.dbLocation })
    .where(
      and(
        eq(databasePreviousCopies.serverId, from.serverId),
        eq(databasePreviousCopies.dbLocation, from.dbLocation),
        sql`not exists (
          select 1 from database_previous_copies t
          where t.server_id = ${databasePreviousCopies.serverId}
            and t.db_location = ${to.dbLocation}
            and t.database = ${databasePreviousCopies.database}
        )`
      )
    )
    .returning({ id: databasePreviousCopies.id });
  return moved.length;
}
