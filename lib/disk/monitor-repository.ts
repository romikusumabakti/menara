import { and, eq, isNotNull, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { environmentServices, servers } from "@/lib/db/schema";
import type { ServerDisk } from "@/lib/disk/types";
import type { ServiceType } from "@/lib/services";

/** A backup folder of an environment whose DB service runs on a server. */
export type BackupFolder = {
  serviceType: ServiceType;
  serviceName: string;
  path: string;
};

export async function listServerIds(): Promise<string[]> {
  const rows = await db
    .select({ id: servers.id })
    .from(servers)
    .orderBy(servers.name);
  return rows.map((r) => r.id);
}

/**
 * The distinct backup folders of the DB services on a server (Kubernetes
 * services have no host path to measure and are left out).
 */
export async function backupFoldersOn(
  serverId: string
): Promise<BackupFolder[]> {
  const rows = await db
    .selectDistinct({
      serviceType: environmentServices.serviceType,
      serviceName: environmentServices.serviceName,
      path: environmentServices.dbBackupPath,
    })
    .from(environmentServices)
    .where(
      and(
        eq(environmentServices.serverId, serverId),
        eq(environmentServices.role, "db"),
        isNotNull(environmentServices.dbBackupPath),
        ne(environmentServices.serviceType, "kubernetes")
      )
    );
  return rows.flatMap((r) => (r.path ? [{ ...r, path: r.path }] : []));
}

/**
 * Read-modify-write of `servers.disk` under a row lock, so two writers (the
 * monitor and a job's preflight) merge instead of overwriting each other.
 * Null when the server no longer exists.
 */
export async function updateServerDisk(
  serverId: string,
  update: (stored: ServerDisk | null) => ServerDisk
): Promise<ServerDisk | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ disk: servers.disk })
      .from(servers)
      .where(eq(servers.id, serverId))
      .for("update");
    if (!row) return null;
    const disk = update(row.disk ?? null);
    await tx.update(servers).set({ disk }).where(eq(servers.id, serverId));
    return disk;
  });
}
