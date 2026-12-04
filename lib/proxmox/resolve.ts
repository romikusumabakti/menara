// A server's comparable addresses for the link rules: its host when that is
// an IPv4 address, else the IPv4 addresses its DNS name resolves to from the
// Menara host. A name that fails to resolve, or an IPv6 host, has none.

import { resolve4 } from "node:dns/promises";
import { isIP } from "node:net";

/** IPv4 addresses of a DNS name; a rejection counts as none. */
export type Resolve = (host: string) => Promise<string[]>;

export const defaultResolve: Resolve = (host) => resolve4(host);

export const normalizeHost = (host: string) => host.trim().toLowerCase();

/**
 * Comparable addresses by normalized host, each distinct DNS name resolved
 * once. `timeoutMs` bounds a lookup (a slow name then counts as none), for
 * readers that must not hang on DNS.
 */
export async function comparableAddresses(
  hosts: string[],
  resolve: Resolve,
  timeoutMs?: number
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const names = new Set<string>();
  for (const raw of hosts) {
    const host = normalizeHost(raw);
    const kind = isIP(host);
    if (kind === 4) out.set(host, [host]);
    else if (kind === 6 || !host) out.set(host, []);
    else names.add(host);
  }
  await Promise.all(
    [...names].map(async (host) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const lookup = Promise.resolve()
        .then(() => resolve(host))
        .then((ips) => ips.filter((ip) => isIP(ip) === 4))
        .catch(() => [] as string[]);
      const bounded =
        timeoutMs === undefined
          ? lookup
          : Promise.race([
              lookup,
              new Promise<string[]>((ok) => {
                timer = setTimeout(() => ok([]), timeoutMs);
              }),
            ]);
      const ips = await bounded;
      if (timer) clearTimeout(timer);
      out.set(host, ips);
    })
  );
  return out;
}
