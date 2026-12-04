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
  /** Hidden from the discovered list: Menara will never manage it. */
  hidden: boolean;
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

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Order-independent: outputs and guest id lists are sorted by id. */
export function computeLinks(
  servers: ServerAddrs[],
  guests: GuestAddrs[]
): LinkResult {
  const result: LinkResult = { autoLinks: [], suggestions: [], drift: [] };
  const byId = new Map(guests.map((g) => [g.guestId, g]));
  // The one candidate rule for the sync and the readers: listed, unlinked
  // and not hidden. A hidden guest a server is linked to still decides that
  // server's drift and moves.
  const candidates = guests.filter(
    (g) => !g.missing && !g.hidden && g.linkedServerId === null
  );

  // Servers without comparable addresses (for example a DNS name that did not
  // resolve this run) produce nothing: no match and no drift.
  const usable = servers.filter((s) => s.addresses.length > 0);

  type Pending = {
    serverId: string;
    linked: boolean;
    matches: string[];
    configMatches: string[];
  };
  const pending: Pending[] = [];
  // How many unlinked servers config-match each guest.
  const configClaims = new Map<string, number>();

  for (const server of usable) {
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

    const matches = candidates.filter((g) =>
      g.addresses.some((a) => own.has(a.address))
    );
    if (matches.length === 0) continue;
    const configMatches = matches.filter((g) =>
      g.addresses.some((a) => a.source === "config" && own.has(a.address))
    );
    if (!server.linkedGuestId)
      for (const g of configMatches)
        configClaims.set(g.guestId, (configClaims.get(g.guestId) ?? 0) + 1);
    pending.push({
      serverId: server.serverId,
      linked: server.linkedGuestId !== null,
      matches: matches.map((g) => g.guestId).sort(byText),
      configMatches: configMatches.map((g) => g.guestId),
    });
  }

  for (const p of pending) {
    if (p.linked) {
      // A move is claimed only on a config address; one name-only match is
      // a guess like any other.
      const kind =
        p.matches.length > 1
          ? "ambiguous"
          : p.configMatches.length === 1
            ? "moved"
            : "guessed";
      result.suggestions.push({
        serverId: p.serverId,
        guestIds: p.matches,
        kind,
      });
      continue;
    }
    const only = p.configMatches.length === 1 ? p.configMatches[0] : undefined;
    if (only && configClaims.get(only) === 1) {
      result.autoLinks.push({ serverId: p.serverId, guestId: only });
      continue;
    }
    const kind =
      p.configMatches.length === 0 && p.matches.length === 1
        ? "guessed"
        : "ambiguous";
    result.suggestions.push({
      serverId: p.serverId,
      guestIds: p.matches,
      kind,
    });
  }

  result.autoLinks.sort((a, b) => byText(a.serverId, b.serverId));
  result.suggestions.sort((a, b) => byText(a.serverId, b.serverId));
  result.drift.sort((a, b) => byText(a.serverId, b.serverId));
  return result;
}
