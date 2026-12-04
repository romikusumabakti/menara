import { queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { api, orFailure } from "@/web/api/client";

// Proxmox discovery, adopt and server links. Every route needs org
// server:manage; the server pages read a server's Proxmox status from the
// servers API (`proxmox` on each row). Refusals carry a `proxmox.errors`
// code.

const routes = api.api.proxmox;

export async function listDiscovered(
  filters: { connectionId?: string; includeHidden?: boolean } = {}
) {
  return parseResponse(
    routes.discovered.$get({
      query: {
        ...(filters.connectionId ? { connectionId: filters.connectionId } : {}),
        ...(filters.includeHidden ? { includeHidden: "true" as const } : {}),
      },
    })
  );
}

export const listDiscoveredQuery = (
  ...args: Parameters<typeof listDiscovered>
) =>
  queryOptions({
    queryKey: ["proxmox", "listDiscovered", args],
    queryFn: () => listDiscovered(...args),
  });

export type DiscoveredGuestRow = Awaited<
  ReturnType<typeof listDiscovered>
>[number];

export async function hideGuest(id: string) {
  return parseResponse(routes.guests[":id"].hide.$post({ param: { id } }));
}

export async function unhideGuest(id: string) {
  return parseResponse(routes.guests[":id"].unhide.$post({ param: { id } }));
}

export async function adoptDefaults(guestId: string) {
  return parseResponse(
    routes.guests[":id"]["adopt-defaults"].$get({ param: { id: guestId } })
  );
}

export const adoptDefaultsQuery = (guestId: string) =>
  queryOptions({
    queryKey: ["proxmox", "adoptDefaults", guestId],
    queryFn: () => adoptDefaults(guestId),
  });

type AdoptBody = Parameters<
  (typeof routes.guests)[":id"]["adopt"]["$post"]
>[0]["json"];

/** A refused adopt carries the refusal's `code` (`proxmoxGuestAlreadyLinked`, …). */
export async function adoptGuest(guestId: string, data: AdoptBody["data"]) {
  return orFailure(
    () =>
      parseResponse(
        routes.guests[":id"].adopt.$post({
          param: { id: guestId },
          json: { data },
        })
      ),
    (message, error) => ({ success: false, message, code: error.code }) as const
  );
}

export async function linkSuggestions(serverId?: string) {
  return parseResponse(
    routes.suggestions.$get({ query: serverId ? { serverId } : {} })
  );
}

export const linkSuggestionsQuery = (serverId?: string) =>
  queryOptions({
    queryKey: ["proxmox", "linkSuggestions", serverId ?? null],
    queryFn: () => linkSuggestions(serverId),
  });

export type LinkSuggestionRow = Awaited<
  ReturnType<typeof linkSuggestions>
>[number];

export async function linkServer(serverId: string, guestId: string) {
  return parseResponse(
    routes.servers[":id"].link.$post({
      param: { id: serverId },
      json: { guestId },
    })
  );
}

export async function unlinkServer(serverId: string) {
  return parseResponse(
    routes.servers[":id"].unlink.$post({ param: { id: serverId } })
  );
}

/** "Update address"; a refusal carries its `code` (`proxmoxAddressNotIp`, …). */
export async function updateServerAddressFromGuest(serverId: string) {
  return orFailure(
    () =>
      parseResponse(
        routes.servers[":id"]["update-address"].$post({
          param: { id: serverId },
        })
      ),
    (message, error) => ({ success: false, message, code: error.code }) as const
  );
}
