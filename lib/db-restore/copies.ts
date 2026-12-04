import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type DatabasePreviousCopy,
  databasePreviousCopies,
} from "@/lib/db/schema";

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
    if (!service.databaseHostId) {
      throw new Error("Shared database service has no database host");
    }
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
