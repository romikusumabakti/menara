// Linking Menara servers to Proxmox guests by address. Pure functions: the
// sync job loads the rows, calls computeLinks and applies the result. Never
// produces an unlink.

import type { AddressCandidate } from "./addresses";

export type ServerAddrs = {
  serverId: string;
  linkedGuestId: string | null;
  /** Comparable addresses: the host if an IP, else its resolved IPv4s. */
  addresses: string[];
};

export type GuestAddrs = {
  guestId: string;
  connectionId: string;
  missing: boolean;
  linkedServerId: string | null;
  addresses: AddressCandidate[];
};

export type LinkSuggestion = {
  serverId: string;
  guestIds: string[];
  kind: "guessed" | "ambiguous" | "moved";
};

export type LinkResult = {
  autoLinks: Array<{ serverId: string; guestId: string }>;
  suggestions: LinkSuggestion[];
  drift: Array<{
    serverId: string;
    guestId: string;
    configAddresses: string[];
  }>;
};

export function computeLinks(
  servers: ServerAddrs[],
  guests: GuestAddrs[]
): LinkResult {
  const result: LinkResult = { autoLinks: [], suggestions: [], drift: [] };
  const byId = new Map(guests.map((g) => [g.guestId, g]));
  const claimed = new Set<string>();
  const candidates = guests.filter(
    (g) => !g.missing && g.linkedServerId === null
  );

  for (const server of servers) {
    const own = new Set(server.addresses);
    const linked = server.linkedGuestId
      ? byId.get(server.linkedGuestId)
      : undefined;

    if (server.linkedGuestId) {
      if (!linked) continue;
      if (!linked.missing) {
        const config = linked.addresses
          .filter((a) => a.source === "config")
          .map((a) => a.address);
        if (config.length > 0 && !config.some((a) => own.has(a)))
          result.drift.push({
            serverId: server.serverId,
            guestId: linked.guestId,
            configAddresses: config,
          });
        continue;
      }
    }

    const pool = candidates.filter((g) => !claimed.has(g.guestId));
    const matches = pool.filter((g) =>
      g.addresses.some((a) => own.has(a.address))
    );
    if (matches.length === 0) continue;
    const ids = matches.map((g) => g.guestId);

    if (server.linkedGuestId) {
      result.suggestions.push({
        serverId: server.serverId,
        guestIds: ids,
        kind: matches.length === 1 ? "moved" : "ambiguous",
      });
      continue;
    }

    const byConfig = matches.filter((g) =>
      g.addresses.some((a) => a.source === "config" && own.has(a.address))
    );
    if (byConfig.length === 1 && byConfig[0]) {
      result.autoLinks.push({
        serverId: server.serverId,
        guestId: byConfig[0].guestId,
      });
      claimed.add(byConfig[0].guestId);
    } else {
      result.suggestions.push({
        serverId: server.serverId,
        guestIds: ids,
        kind: matches.length === 1 ? "guessed" : "ambiguous",
      });
    }
  }
  return result;
}
