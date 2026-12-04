// A server's comparable addresses for the link rules: its host when that is
// an IPv4 address, else the IPv4 addresses its DNS name resolved to at the
// sync's last successful lookup (stored on the server). Only the sync
// resolves; readers use the stored value, so no request waits on DNS.

import { resolve4 } from "node:dns/promises";
import { isIP } from "node:net";
import type { ServerAddrs } from "@/lib/proxmox/matching";

/** IPv4 addresses of a DNS name; a rejection is a failed lookup. */
export type Resolve = (host: string) => Promise<string[]>;

export const defaultResolve: Resolve = (host) => resolve4(host);

export const normalizeHost = (host: string) => host.trim().toLowerCase();

/** A host the sync resolves: neither an IP literal nor blank. */
export function isDnsName(host: string): boolean {
  const h = normalizeHost(host);
  return h !== "" && isIP(h) === 0;
}

/**
 * Resolve each distinct name once. A failed lookup maps to null (the caller
 * keeps what it had); a lookup's non-IPv4 answers are dropped.
 */
export async function resolveNames(
  names: string[],
  resolve: Resolve
): Promise<Map<string, string[] | null>> {
  const distinct = [...new Set(names.map(normalizeHost))];
  return new Map(
    await Promise.all(
      distinct.map(
        async (name) =>
          [
            name,
            await Promise.resolve()
              .then(() => resolve(name))
              .then((ips) => ips.filter((ip) => isIP(ip) === 4))
              .catch(() => null),
          ] as const
      )
    )
  );
}

/** A server's comparable addresses from its host and stored lookup. */
export function storedAddresses(server: {
  host: string;
  resolvedAddresses: string[] | null;
}): string[] {
  const host = normalizeHost(server.host);
  const kind = isIP(host);
  if (kind === 4) return [host];
  if (kind === 6 || host === "") return [];
  return server.resolvedAddresses ?? [];
}

/** The link rules' view of servers: the same for the sync and every reader. */
export function serverAddrs(
  servers: Array<{
    id: string;
    host: string;
    resolvedAddresses: string[] | null;
    proxmoxGuestId: string | null;
  }>
): ServerAddrs[] {
  return servers.map((s) => ({
    serverId: s.id,
    linkedGuestId: s.proxmoxGuestId,
    addresses: storedAddresses(s),
  }));
}
