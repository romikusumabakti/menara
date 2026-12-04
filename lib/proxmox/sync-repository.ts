// The database side of the Proxmox inventory sync (lib/proxmox/sync).

import { and, eq, isNull, notInArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type ProxmoxConnection,
  proxmoxConnections,
  proxmoxGuests,
  servers,
} from "@/lib/db/schema";
import { isUniqueViolation } from "@/lib/people/names";
import type { AddressCandidate } from "@/lib/proxmox/addresses";
import type { ClusterGuest } from "@/lib/proxmox/client";
import type { GuestAddrs } from "@/lib/proxmox/matching";

/** What the sync needs to know about a stored guest to decide on a config read. */
export type KnownGuest = {
  id: string;
  node: string;
  vmid: number;
  name: string;
  configReadAt: Date | null;
  addresses: AddressCandidate[];
};

/**
 * A guest as seen this run. `configReadAt` null keeps the stored value (the
 * config was not read, or the read failed).
 */
export type GuestWrite = ClusterGuest & {
  addresses: AddressCandidate[];
  configReadAt: Date | null;
};

export type LinkServer = {
  id: string;
  name: string;
  host: string;
  /** The sync's last successful lookup of a DNS host; see storedAddresses. */
  resolvedAddresses: string[] | null;
  proxmoxGuestId: string | null;
};

export async function listSyncConnections(): Promise<ProxmoxConnection[]> {
  return db.select().from(proxmoxConnections).orderBy(proxmoxConnections.name);
}

export async function findSyncConnection(
  id: string
): Promise<ProxmoxConnection | null> {
  const [row] = await db
    .select()
    .from(proxmoxConnections)
    .where(eq(proxmoxConnections.id, id))
    .limit(1);
  return row ?? null;
}

export async function listKnownGuests(
  connectionId: string
): Promise<KnownGuest[]> {
  return db
    .select({
      id: proxmoxGuests.id,
      node: proxmoxGuests.node,
      vmid: proxmoxGuests.vmid,
      name: proxmoxGuests.name,
      configReadAt: proxmoxGuests.configReadAt,
      addresses: proxmoxGuests.addresses,
    })
    .from(proxmoxGuests)
    .where(eq(proxmoxGuests.connectionId, connectionId));
}

/**
 * One successful run of a connection, in one transaction: upsert the guests
 * seen (by connection, node and VMID; a seen guest is no longer missing), mark
 * the others missing since `now` unless they already are, and record the
 * sync time with the error cleared. Hidden flags are left alone.
 */
export async function saveSyncedGuests(
  connectionId: string,
  now: Date,
  rows: GuestWrite[]
): Promise<void> {
  await db.transaction(async (tx) => {
    let seenIds: string[] = [];
    if (rows.length > 0) {
      const saved = await tx
        .insert(proxmoxGuests)
        .values(
          rows.map((g) => ({
            connectionId,
            node: g.node,
            vmid: g.vmid,
            type: g.type,
            name: g.name,
            status: g.status,
            template: g.template,
            tags: g.tags,
            maxcpu: g.maxcpu,
            cpu: g.cpu,
            maxmem: g.maxmem,
            mem: g.mem,
            maxdisk: g.maxdisk,
            uptime: g.uptime,
            addresses: g.addresses,
            configReadAt: g.configReadAt,
            lastSeenAt: now,
            missingSince: null,
          }))
        )
        .onConflictDoUpdate({
          target: [
            proxmoxGuests.connectionId,
            proxmoxGuests.node,
            proxmoxGuests.vmid,
          ],
          set: {
            type: sql`excluded.type`,
            name: sql`excluded.name`,
            status: sql`excluded.status`,
            template: sql`excluded.template`,
            tags: sql`excluded.tags`,
            maxcpu: sql`excluded.maxcpu`,
            cpu: sql`excluded.cpu`,
            maxmem: sql`excluded.maxmem`,
            mem: sql`excluded.mem`,
            maxdisk: sql`excluded.maxdisk`,
            uptime: sql`excluded.uptime`,
            addresses: sql`excluded.addresses`,
            configReadAt: sql`coalesce(excluded.config_read_at, ${proxmoxGuests.configReadAt})`,
            lastSeenAt: sql`excluded.last_seen_at`,
            missingSince: null,
          },
        })
        .returning({ id: proxmoxGuests.id });
      seenIds = saved.map((r) => r.id);
    }
    await tx
      .update(proxmoxGuests)
      .set({ missingSince: now })
      .where(
        and(
          eq(proxmoxGuests.connectionId, connectionId),
          isNull(proxmoxGuests.missingSince),
          seenIds.length > 0 ? notInArray(proxmoxGuests.id, seenIds) : undefined
        )
      );
    await tx
      .update(proxmoxConnections)
      .set({ lastSyncAt: now, lastErrorCode: null, lastErrorParams: null })
      .where(eq(proxmoxConnections.id, connectionId));
  });
}

/** A failed run: the coded error is recorded and the last data stays. */
export async function recordSyncFailure(
  connectionId: string,
  code: string,
  params: Record<string, string | number> | null
): Promise<void> {
  await db
    .update(proxmoxConnections)
    .set({ lastErrorCode: code, lastErrorParams: params })
    .where(eq(proxmoxConnections.id, connectionId));
}

/**
 * A guest for the link rules, with what an activity row and a link
 * suggestion name it by.
 */
export type LinkGuest = GuestAddrs & {
  connectionName: string;
  node: string;
  vmid: number;
  name: string;
  type: "qemu" | "lxc";
  status: string;
};

/** Every server and every guest, as the link rules compare them. */
export async function loadLinkInputs(): Promise<{
  servers: LinkServer[];
  guests: LinkGuest[];
}> {
  const serverRows = await db
    .select({
      id: servers.id,
      name: servers.name,
      host: servers.host,
      resolvedAddresses: servers.resolvedAddresses,
      proxmoxGuestId: servers.proxmoxGuestId,
    })
    .from(servers);
  const guestRows = await db
    .select({
      id: proxmoxGuests.id,
      connectionId: proxmoxGuests.connectionId,
      connectionName: proxmoxConnections.name,
      node: proxmoxGuests.node,
      vmid: proxmoxGuests.vmid,
      name: proxmoxGuests.name,
      type: proxmoxGuests.type,
      status: proxmoxGuests.status,
      missingSince: proxmoxGuests.missingSince,
      hiddenAt: proxmoxGuests.hiddenAt,
      addresses: proxmoxGuests.addresses,
    })
    .from(proxmoxGuests)
    .innerJoin(
      proxmoxConnections,
      eq(proxmoxConnections.id, proxmoxGuests.connectionId)
    );
  const linkedBy = new Map<string, string>();
  for (const s of serverRows)
    if (s.proxmoxGuestId) linkedBy.set(s.proxmoxGuestId, s.id);
  return {
    servers: serverRows,
    guests: guestRows.map((g) => ({
      guestId: g.id,
      connectionId: g.connectionId,
      connectionName: g.connectionName,
      node: g.node,
      vmid: g.vmid,
      name: g.name,
      type: g.type,
      status: g.status,
      hidden: g.hiddenAt !== null,
      missing: g.missingSince !== null,
      linkedServerId: linkedBy.get(g.id) ?? null,
      addresses: g.addresses,
    })),
  };
}

/**
 * Store a successful lookup on every server whose host is this name (any
 * case or surrounding spaces). `updated_at` is left alone: it marks
 * credential changes (lib/disk).
 */
export async function saveResolvedAddresses(
  name: string,
  addresses: string[],
  now: Date
): Promise<void> {
  await db
    .update(servers)
    .set({ resolvedAddresses: addresses, resolvedAt: now })
    .where(sql`lower(btrim(${servers.host})) = ${name}`);
}

/**
 * Forget the lookup of a name that no longer exists (ENOTFOUND, ENODATA) on
 * every server whose host is this name. `updated_at` is left alone.
 */
export async function clearResolvedAddresses(name: string): Promise<void> {
  await db
    .update(servers)
    .set({ resolvedAddresses: null, resolvedAt: null })
    .where(sql`lower(btrim(${servers.host})) = ${name}`);
}

/**
 * Link a server to a guest unless either is linked by now (an adopt or a
 * manual link may have raced the sync) or the guest is hidden or missing by
 * now. True when the link was made.
 * `updated_at` is left alone: it marks credential changes (lib/disk).
 */
export async function linkServerToGuest(
  serverId: string,
  guestId: string
): Promise<boolean> {
  const linked = await db
    .update(servers)
    .set({ proxmoxGuestId: guestId })
    .where(
      and(
        eq(servers.id, serverId),
        isNull(servers.proxmoxGuestId),
        sql`not exists (select 1 from ${servers} s where s.proxmox_guest_id = ${guestId})`,
        // Hidden or gone since the run read it: never linked by the sync.
        sql`exists (select 1 from ${proxmoxGuests} g where g.id = ${guestId}
          and g.hidden_at is null and g.missing_since is null)`
      )
    )
    .returning({ id: servers.id })
    .catch((error: unknown) => {
      // The unique link index lost a race with a concurrent link.
      if (isUniqueViolation(error)) return [];
      throw error;
    });
  return linked.length > 0;
}
