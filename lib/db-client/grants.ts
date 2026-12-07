import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { dbClientGrants, environmentServices } from "@/lib/db/schema";

// The record of which databases the DB client's logins hold rights on
// (db_client_grants): a recorded database is opened without another trip
// to the database server. A record only ever goes stale towards "granted
// while it isn't", so whatever may take rights away forgets the record and
// the next open grants again (grants are idempotent): a dropped login, a
// restore, rename or drop of the database, an Assistant re-enable that
// reset the read-only login.

export type GrantKind = "full" | "data" | "read";

type Executor = Pick<typeof db, "select" | "insert" | "delete">;

export async function isDatabaseGranted(
  serviceId: string,
  database: string,
  kind: GrantKind,
  executor: Executor = db
): Promise<boolean> {
  const [row] = await executor
    .select({ id: dbClientGrants.id })
    .from(dbClientGrants)
    .where(
      and(
        eq(dbClientGrants.serviceId, serviceId),
        eq(dbClientGrants.database, database),
        eq(dbClientGrants.loginKind, kind)
      )
    )
    .limit(1);
  return Boolean(row);
}

/** The databases the login of `kind` holds rights on, by name. */
export async function grantedDatabases(
  serviceId: string,
  kind: GrantKind,
  executor: Executor = db
): Promise<string[]> {
  const rows = await executor
    .select({ database: dbClientGrants.database })
    .from(dbClientGrants)
    .where(
      and(
        eq(dbClientGrants.serviceId, serviceId),
        eq(dbClientGrants.loginKind, kind)
      )
    );
  return rows.map((r) => r.database).sort();
}

export async function recordDatabaseGrant(
  serviceId: string,
  database: string,
  kind: GrantKind,
  executor: Executor = db
): Promise<void> {
  await executor
    .insert(dbClientGrants)
    .values({ serviceId, database, loginKind: kind })
    .onConflictDoNothing();
}

/** Forgets every database of the login of `kind` (the login was dropped or reset). */
export async function forgetGrants(
  serviceId: string,
  kind: GrantKind,
  executor: Executor = db
): Promise<void> {
  await executor
    .delete(dbClientGrants)
    .where(
      and(
        eq(dbClientGrants.serviceId, serviceId),
        eq(dbClientGrants.loginKind, kind)
      )
    );
}

/**
 * Forgets `databases` for every db service at the database location (the
 * server and the container or unit it runs in): a restore, rename or drop
 * changed them under every environment that points there.
 */
export async function forgetDatabaseGrantsAt(
  location: { serverId: string; serviceName: string },
  databases: string[]
): Promise<void> {
  if (databases.length === 0) return;
  const services = db
    .select({ id: environmentServices.id })
    .from(environmentServices)
    .where(
      and(
        eq(environmentServices.serverId, location.serverId),
        eq(environmentServices.serviceName, location.serviceName),
        eq(environmentServices.role, "db")
      )
    );
  await db
    .delete(dbClientGrants)
    .where(
      and(
        inArray(dbClientGrants.serviceId, services),
        inArray(dbClientGrants.database, databases)
      )
    );
}
