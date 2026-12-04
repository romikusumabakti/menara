// A server's comparable addresses for the link rules: its host when that is
// an IPv4 address, else the IPv4 addresses its DNS name resolved to at the
// sync's last successful lookup (stored on the server). Only the sync
// resolves; readers (suggestions, drift) use the stored value, so no request
// waits on DNS. Auto-linking uses only this run's lookups (freshAddresses).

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
 * One name's lookup this run: its IPv4 addresses, "gone" when the name no
 * longer exists (NXDOMAIN or no A records), or "failed" for a transient error
 * (SERVFAIL, a timeout, a refused query).
 */
export type Lookup = string[] | "gone" | "failed";

// The answers that mean the name has no addresses at all, not a lookup that
// may succeed on the next run.
const GONE_CODES = new Set(["ENOTFOUND", "ENODATA"]);

function lookupFailure(error: unknown): Lookup {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && GONE_CODES.has(code) ? "gone" : "failed";
}

/** Resolve each distinct name once; a lookup's non-IPv4 answers are dropped. */
export async function resolveNames(
  names: string[],
  resolve: Resolve
): Promise<Map<string, Lookup>> {
  const distinct = [...new Set(names.map(normalizeHost))];
  return new Map(
    await Promise.all(
      distinct.map(
        async (name) =>
          [
            name,
            await Promise.resolve()
              .then(() => resolve(name))
              .then((ips): Lookup => ips.filter((ip) => isIP(ip) === 4))
              .catch(lookupFailure),
          ] as const
      )
    )
  );
}

/**
 * A server's addresses for auto-linking: its host when that is an IPv4
 * address, else only what its name resolved to in this run. A stored lookup
 * never auto-links: the name may be gone and its old IP reused by a new VM.
 */
export function freshAddresses(
  server: { host: string },
  lookups: Map<string, Lookup>
): string[] {
  const host = normalizeHost(server.host);
  const kind = isIP(host);
  if (kind === 4) return [host];
  if (kind === 6 || host === "") return [];
  const fresh = lookups.get(host);
  return Array.isArray(fresh) ? fresh : [];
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
