import { and, eq, isNotNull, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { environmentServices } from "@/lib/db/schema";

/**
 * The configured databases of every other db service bound to the same
 * database location as `service` (the same server and the same container,
 * unit or host, as dbLocationOf keys a dedicated binding; a shared binding
 * whose host runs there too). Admin/infra may bind several environments,
 * even of other projects, to one database server: these are theirs, never
 * this environment's (the DB client's grant boundary).
 */
export async function coLocatedDatabaseNames(service: {
  id: string;
  serverId: string;
  serviceName: string;
}): Promise<string[]> {
  const rows = await db
    .select({ dbName: environmentServices.dbName })
    .from(environmentServices)
    .where(
      and(
        eq(environmentServices.role, "db"),
        eq(environmentServices.serverId, service.serverId),
        eq(environmentServices.serviceName, service.serviceName),
        ne(environmentServices.id, service.id),
        isNotNull(environmentServices.dbName)
      )
    );
  return [
    ...new Set(rows.map((r) => r.dbName).filter((n): n is string => !!n)),
  ].sort();
}
