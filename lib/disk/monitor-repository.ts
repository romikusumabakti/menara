import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { environmentServices, servers, users } from "@/lib/db/schema";
import { diskTransition } from "@/lib/disk/notify";
import type { ServerDisk } from "@/lib/disk/types";
import {
  DISK_ALERT_ROLES,
  type DiskNotice,
  notifyServerDisk,
} from "@/lib/notifications";
import type { ServiceType } from "@/lib/services";

/** A backup folder of an environment whose DB service runs on a server. */
export type BackupFolder = {
  serviceType: ServiceType;
  serviceName: string;
  path: string;
};

/** A server as the sweep sees it: its last disk check and when it last changed. */
export type SweepServer = {
  id: string;
  disk: ServerDisk | null;
  /**
   * The later of updatedAt (bumped by every edit of the address, user,
   * password or key) and hostKeyPinnedAt (a trusted new host key).
   */
  credentialsChangedAt: Date;
};

export async function listSweepServers(): Promise<SweepServer[]> {
  const rows = await db
    .select({
      id: servers.id,
      disk: servers.disk,
      updatedAt: servers.updatedAt,
      hostKeyPinnedAt: servers.hostKeyPinnedAt,
    })
    .from(servers)
    .orderBy(servers.name);
  return rows.map((r) => ({
    id: r.id,
    disk: r.disk ?? null,
    credentialsChangedAt:
      r.hostKeyPinnedAt && r.hostKeyPinnedAt > r.updatedAt
        ? r.hostKeyPinnedAt
        : r.updatedAt,
  }));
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
 * The same lock decides disk notifications: a change of the last known
 * status (see diskTransition) is stored as `notifiedStatus` with the new
 * document, so concurrent writers can't both announce it; the admin/infra
 * rows are written once the transaction has committed.
 * Null when the server no longer exists.
 */
export async function updateServerDisk(
  serverId: string,
  update: (stored: ServerDisk | null) => ServerDisk
): Promise<ServerDisk | null> {
  const { disk, notice } = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ disk: servers.disk, name: servers.name })
      .from(servers)
      .where(eq(servers.id, serverId))
      .for("update");
    if (!row) return { disk: null, notice: null };
    const stored = row.disk ?? null;
    const next = update(stored);
    const transition = diskTransition(stored?.notifiedStatus, next.status);
    const { notifiedStatus: _replaced, ...rest } = next;
    const disk: ServerDisk = transition.notifiedStatus
      ? { ...rest, notifiedStatus: transition.notifiedStatus }
      : rest;
    await tx.update(servers).set({ disk }).where(eq(servers.id, serverId));
    if (!transition.notify || !transition.notifiedStatus) {
      return { disk, notice: null };
    }
    const recipients = await tx
      .select({ id: users.id })
      .from(users)
      .where(inArray(users.role, [...DISK_ALERT_ROLES]));
    const notice: DiskNotice = {
      kind: transition.notify,
      serverId,
      serverName: row.name,
      status: transition.notifiedStatus,
      userIds: recipients.map((r) => r.id),
    };
    return { disk, notice };
  });
  // Never fails the write that caused it (createNotification logs and
  // swallows its own errors).
  if (notice) await notifyServerDisk(notice);
  return disk;
}
