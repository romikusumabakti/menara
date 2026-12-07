import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type DatabasePreviousCopy,
  databasePreviousCopies,
  environmentServices,
  environments,
  runs,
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
 * The safety-dump files the bookkeeping records on a server (mechanism
 * `dump`), whatever location recorded them, with the folder each was
 * written to: two locations whose backup paths name the same folder see the
 * same files, so a file is a previous copy (not a backup) to both.
 */
export async function recordedDumpCopiesOnServer(
  serverId: string
): Promise<{ copyName: string; copyFolder: string | null }[]> {
  return await db
    .select({
      copyName: databasePreviousCopies.copyName,
      copyFolder: databasePreviousCopies.copyFolder,
    })
    .from(databasePreviousCopies)
    .where(
      and(
        eq(databasePreviousCopies.serverId, serverId),
        eq(databasePreviousCopies.mechanism, "dump")
      )
    );
}

/**
 * The previous-copy databases the bookkeeping records at a location
 * (mechanism `swap`), with the database each belongs to: databases on the
 * server that are previous copies, not databases of their own.
 */
export async function recordedSwapCopies(
  loc: DbLocation
): Promise<{ database: string; copyName: string }[]> {
  return await db
    .select({
      database: databasePreviousCopies.database,
      copyName: databasePreviousCopies.copyName,
    })
    .from(databasePreviousCopies)
    .where(
      and(
        eq(databasePreviousCopies.serverId, loc.serverId),
        eq(databasePreviousCopies.dbLocation, loc.dbLocation),
        eq(databasePreviousCopies.mechanism, "swap")
      )
    );
}

/**
 * The names of the previous-copy databases recorded where `service` lives,
 * or none when they cannot be read (callers then treat every database as
 * an ordinary one, the strict side).
 */
export async function recordedCopyNamesOf(
  service: DbLocationSource
): Promise<string[]> {
  try {
    return (await recordedSwapCopies(dbLocationOf(service))).map(
      (c) => c.copyName
    );
  } catch {
    return [];
  }
}

/** The databases at a location that have a previous copy recorded, and how it is kept. */
export async function previousCopiesAt(
  loc: DbLocation
): Promise<
  { database: string; mechanism: "swap" | "dump"; copyName: string }[]
> {
  return await db
    .select({
      database: databasePreviousCopies.database,
      mechanism: databasePreviousCopies.mechanism,
      copyName: databasePreviousCopies.copyName,
    })
    .from(databasePreviousCopies)
    .where(
      and(
        eq(databasePreviousCopies.serverId, loc.serverId),
        eq(databasePreviousCopies.dbLocation, loc.dbLocation)
      )
    );
}

/**
 * A copy of `database` recorded for the same dedicated service name on
 * ANOTHER server that no db service uses any more: left behind when the
 * environment's database moved servers (relocatePreviousCopies only follows
 * a rename on the same server). Only a copy made by a run of `projectId`'s
 * environments counts (another project's copy is not this one's to see or
 * forget); a copy whose run is gone, or that was adopted, is never matched.
 * Null when there is none, or when a db service still lives there (then the
 * copy is that environment's).
 */
export async function strandedPreviousCopy(
  loc: DbLocation,
  database: string,
  projectId: string
): Promise<DatabasePreviousCopy | null> {
  if (!loc.dbLocation.startsWith("service:")) return null;
  const serviceName = loc.dbLocation.slice("service:".length);
  const [row] = await db
    .select()
    .from(databasePreviousCopies)
    .where(
      and(
        ne(databasePreviousCopies.serverId, loc.serverId),
        eq(databasePreviousCopies.dbLocation, loc.dbLocation),
        eq(databasePreviousCopies.database, database),
        sql`not exists (
          select 1 from ${environmentServices} s
          where s.role = 'db'
            and s.server_id = ${databasePreviousCopies.serverId}
            and s.service_name = ${serviceName}
            and s.db_kind is distinct from 'shared'
        )`,
        sql`exists (
          select 1 from ${runs} r
          join ${environments} e on e.id = r.environment_id
          where r.id = ${databasePreviousCopies.runId}
            and e.project_id = ${projectId}
        )`
      )
    )
    .orderBy(databasePreviousCopies.createdAt)
    .limit(1);
  return row ?? null;
}

/**
 * Whether the run that recorded a copy succeeded; false when it failed, is
 * still marked running (interrupted), or is gone.
 */
export async function previousCopyRunSucceeded(
  runId: string | null
): Promise<boolean> {
  if (!runId) return false;
  const [row] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);
  return row?.status === "success";
}

/** Remove one record by its id (a stranded copy, which has no location of its own here). */
export async function deletePreviousCopyById(id: string): Promise<void> {
  await db
    .delete(databasePreviousCopies)
    .where(eq(databasePreviousCopies.id, id));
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
 * Nothing moves while another dedicated database service still runs under
 * the old name on that server: the copies are its databases' (the check
 * strandedPreviousCopy makes; call it after the renamed row is saved). A
 * copy whose database already has a row at the new location is left where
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
  if (!from.dbLocation.startsWith("service:")) return 0;
  const oldName = from.dbLocation.slice("service:".length);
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
        )`,
        sql`not exists (
          select 1 from ${environmentServices} s
          where s.role = 'db'
            and s.server_id = ${from.serverId}
            and s.service_name = ${oldName}
            and s.db_kind is distinct from 'shared'
        )`
      )
    )
    .returning({ id: databasePreviousCopies.id });
  return moved.length;
}
