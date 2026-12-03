import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { environmentServices, environments, servers } from "@/lib/db/schema";
import type { ServerDisk } from "@/lib/disk/types";

export async function findServerForDiskCheck(serverId: string): Promise<{
  id: string;
  infraOnly: boolean;
  disk: ServerDisk | null;
} | null> {
  const [row] = await db
    .select({
      id: servers.id,
      infraOnly: servers.infraOnly,
      disk: servers.disk,
    })
    .from(servers)
    .where(eq(servers.id, serverId))
    .limit(1);
  return row ?? null;
}

/** The projects with an environment whose services run on the server. */
export async function projectIdsUsingServer(
  serverId: string
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ projectId: environments.projectId })
    .from(environmentServices)
    .innerJoin(
      environments,
      eq(environmentServices.environmentId, environments.id)
    )
    .where(eq(environmentServices.serverId, serverId));
  return rows.map((r) => r.projectId);
}
