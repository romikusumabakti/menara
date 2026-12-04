// The Proxmox side of a Menara server as its readers show it: the linked
// guest's status and last metrics, a link to it in the Proxmox web UI, and
// whether its config address differs from the server's. Visibility follows
// the server: callers have already gated the server rows.

import { eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { proxmoxConnections, proxmoxGuests } from "@/lib/db/schema";
import type { AddressCandidate } from "@/lib/proxmox/addresses";
import { computeLinks, type LinkResult } from "@/lib/proxmox/matching";
import { serverAddrs } from "@/lib/proxmox/resolve";
import type { GuestType } from "@/lib/proxmox/types";

export type ServerProxmox = {
  connectionName: string;
  node: string;
  vmid: number;
  type: GuestType;
  /** As Proxmox reports it, or "missing" once the guest is gone from it. */
  status: string;
  cpu: number;
  maxcpu: number;
  mem: number;
  maxmem: number;
  uptime: number;
  lastSeenAt: Date;
  webUrl: string;
  /** The guest's config addresses when none equals the server's. */
  drift: { configAddresses: string[] } | null;
};

/**
 * The guest in the Proxmox web UI. The `#v1:…` state token is the GUI's own
 * (undocumented); `apiUrl` is the connection's normalized `https://host:port`.
 */
export function proxmoxWebUrl(
  apiUrl: string,
  type: GuestType,
  vmid: number
): string {
  return `${apiUrl.replace(/\/+$/, "")}/#v1:0:=${type}%2F${vmid}:4:::::::`;
}

/** The adopt form's host: the first config address, else the name guess. */
export function adoptHost(addresses: AddressCandidate[]): {
  host: string | null;
  hostSource: AddressCandidate["source"] | null;
} {
  const best =
    addresses.find((a) => a.source === "config") ??
    addresses.find((a) => a.source === "name");
  return best
    ? { host: best.address, hostSource: best.source }
    : { host: null, hostSource: null };
}

/**
 * The suggestions worth showing: without guests the next sync will auto-link
 * anyway (computeLinks already offers only listed, unlinked, visible
 * guests), dropping suggestions left empty. A linked server's single
 * remaining candidate is a move.
 */
export function visibleSuggestions(
  result: LinkResult,
  linkedServers: Map<string, boolean>
): LinkResult["suggestions"] {
  const autoLinked = new Set(result.autoLinks.map((l) => l.guestId));
  const out: LinkResult["suggestions"] = [];
  for (const s of result.suggestions) {
    const guestIds = s.guestIds.filter((id) => !autoLinked.has(id));
    if (guestIds.length === 0) continue;
    const kind =
      guestIds.length < s.guestIds.length && linkedServers.get(s.serverId)
        ? guestIds.length === 1
          ? "moved"
          : "ambiguous"
        : s.kind;
    out.push({ serverId: s.serverId, guestIds, kind });
  }
  return out;
}

/**
 * The `proxmox` field of each server row, null for an unlinked server. Drift
 * compares the sync's stored lookup of a DNS host: no request resolves.
 */
export async function serverProxmoxFor(
  rows: Array<{
    id: string;
    host: string;
    resolvedAddresses: string[] | null;
    proxmoxGuestId: string | null;
  }>
): Promise<Map<string, ServerProxmox | null>> {
  const out = new Map<string, ServerProxmox | null>();
  for (const r of rows) out.set(r.id, null);
  const guestIds = [
    ...new Set(
      rows.flatMap((r) => (r.proxmoxGuestId ? [r.proxmoxGuestId] : []))
    ),
  ];
  if (guestIds.length === 0) return out;

  const guests = await db
    .select({
      id: proxmoxGuests.id,
      connectionId: proxmoxGuests.connectionId,
      connectionName: proxmoxConnections.name,
      apiUrl: proxmoxConnections.apiUrl,
      node: proxmoxGuests.node,
      vmid: proxmoxGuests.vmid,
      type: proxmoxGuests.type,
      status: proxmoxGuests.status,
      cpu: proxmoxGuests.cpu,
      maxcpu: proxmoxGuests.maxcpu,
      mem: proxmoxGuests.mem,
      maxmem: proxmoxGuests.maxmem,
      uptime: proxmoxGuests.uptime,
      lastSeenAt: proxmoxGuests.lastSeenAt,
      missingSince: proxmoxGuests.missingSince,
      addresses: proxmoxGuests.addresses,
    })
    .from(proxmoxGuests)
    .innerJoin(
      proxmoxConnections,
      eq(proxmoxConnections.id, proxmoxGuests.connectionId)
    )
    .where(inArray(proxmoxGuests.id, guestIds));
  const byId = new Map(guests.map((g) => [g.id, g]));

  const linked = rows.flatMap((r) => {
    const guest = r.proxmoxGuestId ? byId.get(r.proxmoxGuestId) : undefined;
    return guest ? [{ row: r, guest }] : [];
  });
  const driftable = linked.filter(
    ({ guest }) =>
      guest.missingSince === null &&
      guest.addresses.some((a) => a.source === "config")
  );
  const { drift } = computeLinks(
    serverAddrs(driftable.map(({ row }) => row)),
    driftable.map(({ guest }) => ({
      guestId: guest.id,
      connectionId: guest.connectionId,
      missing: false,
      hidden: false,
      linkedServerId: null,
      addresses: guest.addresses,
    }))
  );
  const driftBy = new Map(drift.map((d) => [d.serverId, d.configAddresses]));

  for (const { row, guest } of linked) {
    const configAddresses = driftBy.get(row.id);
    out.set(row.id, {
      connectionName: guest.connectionName,
      node: guest.node,
      vmid: guest.vmid,
      type: guest.type,
      status: guest.missingSince ? "missing" : guest.status,
      cpu: guest.cpu,
      maxcpu: guest.maxcpu,
      mem: guest.mem,
      maxmem: guest.maxmem,
      uptime: guest.uptime,
      lastSeenAt: guest.lastSeenAt,
      webUrl: proxmoxWebUrl(guest.apiUrl, guest.type, guest.vmid),
      drift: configAddresses ? { configAddresses } : null,
    });
  }
  return out;
}
