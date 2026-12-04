import { isIP } from "node:net";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { recordActivity } from "@/lib/activity";
import { requireOrgPermission } from "@/lib/authz";
import { db } from "@/lib/db";
import {
  proxmoxConnections,
  proxmoxGuests,
  type Server,
  servers,
} from "@/lib/db/schema";
import { isUniqueViolation } from "@/lib/people/names";
import type { AddressCandidate } from "@/lib/proxmox/addresses";
import { computeLinks, type LinkSuggestion } from "@/lib/proxmox/matching";
import { serverAddrs } from "@/lib/proxmox/resolve";
import { adoptHost, visibleSuggestions } from "@/lib/proxmox/server-status";
import { loadLinkInputs } from "@/lib/proxmox/sync-repository";
import type { GuestType } from "@/lib/proxmox/types";
import type { ActionResponse } from "@/lib/types";
import { type ServerInput, uuidSchema } from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import {
  insertServer,
  prepareNewServer,
  recordServerCreated,
  updateServer,
} from "@/server/services/servers";

/**
 * Proxmox guests on the Menara side: the discovered list (guests no server is
 * linked to), hiding, adopting a guest as a new server, linking and unlinking
 * servers, and taking a server's address from its guest. Proxmox itself is
 * never called here: everything reads what the sync stored.
 *
 * Every exported function checks org server:manage itself, before any read.
 */

type DiscoveryErrorCode =
  | "proxmoxGuestNotFound"
  | "proxmoxServerNotFound"
  | "proxmoxGuestAlreadyLinked"
  | "proxmoxGuestMissing"
  | "proxmoxNotLinked"
  | "proxmoxAddressNotIp"
  | "proxmoxNoConfigAddress";

// English fallbacks; the UI words each refusal from its code.
const MESSAGES: Record<DiscoveryErrorCode, string> = {
  proxmoxGuestNotFound: "No such Proxmox guest",
  proxmoxServerNotFound: "No such server",
  proxmoxGuestAlreadyLinked: "Another server is already linked to this guest",
  proxmoxGuestMissing: "Proxmox no longer reports this guest",
  proxmoxNotLinked: "The server is not linked to a Proxmox guest",
  proxmoxAddressNotIp:
    "The server's host is a DNS name; Menara never replaces it with an IP",
  proxmoxNoConfigAddress:
    "The guest's config does not have exactly one static address",
};

const STATUS: Record<DiscoveryErrorCode, ContentfulStatusCode> = {
  proxmoxGuestNotFound: 404,
  proxmoxServerNotFound: 404,
  proxmoxGuestAlreadyLinked: 409,
  proxmoxGuestMissing: 409,
  proxmoxNotLinked: 409,
  proxmoxAddressNotIp: 409,
  proxmoxNoConfigAddress: 409,
};

function refuse(code: DiscoveryErrorCode): never {
  throw new CodedHTTPException(STATUS[code], code, MESSAGES[code]);
}

const manage = () => requireOrgPermission({ server: ["manage"] });

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

// A guest with its connection's name, as activity rows name it.
const guestColumns = {
  id: proxmoxGuests.id,
  connectionId: proxmoxGuests.connectionId,
  connectionName: proxmoxConnections.name,
  node: proxmoxGuests.node,
  vmid: proxmoxGuests.vmid,
  type: proxmoxGuests.type,
  name: proxmoxGuests.name,
  template: proxmoxGuests.template,
  missingSince: proxmoxGuests.missingSince,
  addresses: proxmoxGuests.addresses,
};

/**
 * One guest, or the coded 404. `lock` takes its row lock so a sync cannot
 * mark it missing in between (the connection row is only joined).
 */
async function findGuest(ex: Executor, id: string, lock = false) {
  const query = ex
    .select(guestColumns)
    .from(proxmoxGuests)
    .innerJoin(
      proxmoxConnections,
      eq(proxmoxConnections.id, proxmoxGuests.connectionId)
    )
    .where(eq(proxmoxGuests.id, id))
    .limit(1);
  const [row] = lock
    ? await query.for("update", { of: proxmoxGuests })
    : await query;
  return row ?? refuse("proxmoxGuestNotFound");
}

type FoundGuest = Awaited<ReturnType<typeof findGuest>>;

/** A guest a server may be linked to: listed by Proxmox, not a template. */
function requireLinkable(guest: FoundGuest): void {
  // Templates are never offered, so one is as good as unknown.
  if (guest.template) refuse("proxmoxGuestNotFound");
  if (guest.missingSince) refuse("proxmoxGuestMissing");
}

async function linkedServerOf(
  ex: Executor,
  guestId: string
): Promise<string | null> {
  const [row] = await ex
    .select({ id: servers.id })
    .from(servers)
    .where(eq(servers.proxmoxGuestId, guestId))
    .limit(1);
  return row?.id ?? null;
}

const guestData = (guest: FoundGuest) => ({
  guest: guest.name,
  connection: guest.connectionName,
  node: guest.node,
  vmid: guest.vmid,
});

const fromData = (guest: FoundGuest) => ({
  fromGuest: guest.name,
  fromConnection: guest.connectionName,
  fromNode: guest.node,
  fromVmid: guest.vmid,
});

export type DiscoveredGuest = {
  id: string;
  connectionId: string;
  connectionName: string;
  node: string;
  vmid: number;
  type: GuestType;
  name: string;
  status: string;
  tags: string[];
  addresses: AddressCandidate[];
  cpu: number;
  maxcpu: number;
  mem: number;
  maxmem: number;
  maxdisk: number;
  uptime: number;
  lastSeenAt: Date;
  hiddenAt: Date | null;
};

export const listDiscoveredSchema = z.object({
  connectionId: uuidSchema.optional(),
  includeHidden: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
});

/**
 * Guests Proxmox still reports that no server is linked to, templates
 * excluded; hidden ones only with `includeHidden`.
 */
export async function listDiscovered(
  options: { connectionId?: string; includeHidden?: boolean } = {}
): Promise<DiscoveredGuest[]> {
  await manage();
  return db
    .select({
      id: proxmoxGuests.id,
      connectionId: proxmoxGuests.connectionId,
      connectionName: proxmoxConnections.name,
      node: proxmoxGuests.node,
      vmid: proxmoxGuests.vmid,
      type: proxmoxGuests.type,
      name: proxmoxGuests.name,
      status: proxmoxGuests.status,
      tags: proxmoxGuests.tags,
      addresses: proxmoxGuests.addresses,
      cpu: proxmoxGuests.cpu,
      maxcpu: proxmoxGuests.maxcpu,
      mem: proxmoxGuests.mem,
      maxmem: proxmoxGuests.maxmem,
      maxdisk: proxmoxGuests.maxdisk,
      uptime: proxmoxGuests.uptime,
      lastSeenAt: proxmoxGuests.lastSeenAt,
      hiddenAt: proxmoxGuests.hiddenAt,
    })
    .from(proxmoxGuests)
    .innerJoin(
      proxmoxConnections,
      eq(proxmoxConnections.id, proxmoxGuests.connectionId)
    )
    .where(
      and(
        eq(proxmoxGuests.template, false),
        isNull(proxmoxGuests.missingSince),
        sql`not exists (select 1 from ${servers} where ${servers.proxmoxGuestId} = ${proxmoxGuests.id})`,
        options.connectionId
          ? eq(proxmoxGuests.connectionId, options.connectionId)
          : undefined,
        options.includeHidden ? undefined : isNull(proxmoxGuests.hiddenAt)
      )
    )
    .orderBy(proxmoxConnections.name, proxmoxGuests.name, proxmoxGuests.vmid);
}

async function setHidden(
  id: string,
  hidden: boolean
): Promise<{ id: string; hiddenAt: Date | null }> {
  const session = await manage();
  const guest = await findGuest(db, id);
  const [saved] = await db
    .update(proxmoxGuests)
    .set(
      hidden
        ? { hiddenAt: new Date(), hiddenBy: session.user.id }
        : { hiddenAt: null, hiddenBy: null }
    )
    .where(eq(proxmoxGuests.id, id))
    .returning({ id: proxmoxGuests.id, hiddenAt: proxmoxGuests.hiddenAt });
  if (!saved) return refuse("proxmoxGuestNotFound");
  await recordActivity({
    actorId: session.user.id,
    action: hidden ? "proxmox.guest.hidden" : "proxmox.guest.unhidden",
    entityType: "proxmox_guest",
    entityId: id,
    data: guestData(guest),
  });
  return saved;
}

/** Hide a guest from the discovered list for everyone. */
export const hideGuest = (id: string) => setHidden(id, true);
export const unhideGuest = (id: string) => setHidden(id, false);

export type AdoptDefaults = {
  name: string;
  host: string | null;
  hostSource: AddressCandidate["source"] | null;
  /** The username of the server adopted last from this connection. */
  username: string | null;
};

/** What the adopt form starts with. */
export async function adoptDefaults(guestId: string): Promise<AdoptDefaults> {
  await manage();
  const guest = await findGuest(db, guestId);
  const [last] = await db
    .select({ username: servers.username })
    .from(servers)
    .innerJoin(proxmoxGuests, eq(proxmoxGuests.id, servers.proxmoxGuestId))
    .where(eq(proxmoxGuests.connectionId, guest.connectionId))
    .orderBy(desc(servers.createdAt), desc(servers.id))
    .limit(1);
  return {
    name: guest.name,
    ...adoptHost(guest.addresses),
    username: last?.username ?? null,
  };
}

/**
 * Create a server from the form and link it to the guest, in one
 * transaction: the guest is re-checked (still listed, still unlinked) under
 * its row lock, and the server row is inserted with its link. Records
 * `server.created` and `proxmox.guest.adopted` once committed.
 */
export async function adoptGuest(
  guestId: string,
  input: ServerInput
): Promise<ActionResponse<Server>> {
  const session = await manage();
  const prepared = await prepareNewServer(input);
  if (!prepared.success) return prepared;
  const t = await getServerTranslator("actionErrors");
  let adopted: { created: Server; guest: FoundGuest };
  try {
    adopted = await db.transaction(async (tx) => {
      const guest = await findGuest(tx, guestId, true);
      requireLinkable(guest);
      if (await linkedServerOf(tx, guestId))
        refuse("proxmoxGuestAlreadyLinked");
      const created = await insertServer(tx, {
        ...prepared.values,
        proxmoxGuestId: guestId,
      });
      return { created, guest };
    });
  } catch (error) {
    if (error instanceof CodedHTTPException) throw error;
    // The unique link index lost a race with a sync or another adopt.
    if (isUniqueViolation(error)) refuse("proxmoxGuestAlreadyLinked");
    console.error(`Failed to adopt Proxmox guest ${guestId}:`, error);
    return { success: false, message: t("serverCreateFailed") };
  }
  const { created, guest } = adopted;
  await recordServerCreated(session.user.id, created);
  await recordActivity({
    actorId: session.user.id,
    action: "proxmox.guest.adopted",
    entityType: "server",
    entityId: created.id,
    data: { server: created.name, ...guestData(guest) },
  });
  return { success: true, data: created, message: t("serverCreated") };
}

export type SuggestedGuest = {
  id: string;
  name: string;
  connectionName: string;
  node: string;
  vmid: number;
  type: GuestType;
  status: string;
  addresses: AddressCandidate[];
};

export type ServerLinkSuggestion = {
  serverId: string;
  serverName: string;
  kind: LinkSuggestion["kind"];
  /** The guest the server is linked to now; linking replaces it. */
  current: { connectionName: string; node: string; vmid: number } | null;
  guests: SuggestedGuest[];
};

/**
 * One-click link suggestions over the current inventory (all servers, or
 * one): guessed and ambiguous matches for unlinked servers, and a re-link for
 * a server whose guest went missing. Hidden guests are never offered, nor a
 * guest a server is linked to or the next sync will auto-link. DNS hosts
 * compare the sync's stored lookup: nothing is resolved here.
 */
export async function linkSuggestions(
  serverId?: string
): Promise<ServerLinkSuggestion[]> {
  await manage();
  const inputs = await loadLinkInputs();
  if (inputs.guests.length === 0) return [];
  // Always over every server, as the sync computes: whether a match is
  // unique depends on the other servers too. One server only filters.
  const result = computeLinks(serverAddrs(inputs.servers), inputs.guests);
  const visible = visibleSuggestions(
    result,
    new Map(inputs.servers.map((s) => [s.id, s.proxmoxGuestId !== null]))
  ).filter((s) => !serverId || s.serverId === serverId);
  const guestById = new Map(inputs.guests.map((g) => [g.guestId, g]));
  const serverById = new Map(inputs.servers.map((s) => [s.id, s]));
  return visible.map((s) => {
    const server = serverById.get(s.serverId);
    const current = server?.proxmoxGuestId
      ? guestById.get(server.proxmoxGuestId)
      : undefined;
    return {
      serverId: s.serverId,
      serverName: server?.name ?? "",
      kind: s.kind,
      current: current
        ? {
            connectionName: current.connectionName,
            node: current.node,
            vmid: current.vmid,
          }
        : null,
      guests: s.guestIds.flatMap((id) => {
        const g = guestById.get(id);
        return g
          ? [
              {
                id: g.guestId,
                name: g.name,
                connectionName: g.connectionName,
                node: g.node,
                vmid: g.vmid,
                type: g.type,
                status: g.status,
                addresses: g.addresses,
              },
            ]
          : [];
      }),
    };
  });
}

async function lockServer(tx: Tx, id: string) {
  const [row] = await tx
    .select({
      id: servers.id,
      name: servers.name,
      host: servers.host,
      proxmoxGuestId: servers.proxmoxGuestId,
    })
    .from(servers)
    .where(eq(servers.id, id))
    .for("update");
  return row ?? refuse("proxmoxServerNotFound");
}

/**
 * Link a server to a guest by hand (a suggestion's "Link"). A server linked
 * to another guest is re-linked: the case of a VM that moved node or VMID.
 */
export async function linkServer(
  serverId: string,
  guestId: string
): Promise<{ serverId: string; guestId: string }> {
  const session = await manage();
  let linked: {
    server: { name: string };
    guest: FoundGuest;
    previous: FoundGuest | null;
  } | null;
  try {
    linked = await db.transaction(async (tx) => {
      const server = await lockServer(tx, serverId);
      const guest = await findGuest(tx, guestId, true);
      requireLinkable(guest);
      if (server.proxmoxGuestId === guestId) return null;
      const [other] = await tx
        .select({ id: servers.id })
        .from(servers)
        .where(
          and(eq(servers.proxmoxGuestId, guestId), ne(servers.id, serverId))
        )
        .limit(1);
      if (other) refuse("proxmoxGuestAlreadyLinked");
      const previous = server.proxmoxGuestId
        ? await findGuest(tx, server.proxmoxGuestId)
        : null;
      // `updated_at` is left alone: it marks credential changes (lib/disk).
      await tx
        .update(servers)
        .set({ proxmoxGuestId: guestId })
        .where(eq(servers.id, serverId));
      return { server, guest, previous };
    });
  } catch (error) {
    if (isUniqueViolation(error)) refuse("proxmoxGuestAlreadyLinked");
    throw error;
  }
  if (linked)
    await recordActivity({
      actorId: session.user.id,
      action: "server.proxmoxLinked",
      entityType: "server",
      entityId: serverId,
      // A re-link also names the guest it was linked to. Activity data is
      // flat, so the previous guest's fields carry a `from` prefix.
      data: {
        server: linked.server.name,
        ...guestData(linked.guest),
        ...(linked.previous ? fromData(linked.previous) : {}),
      },
    });
  return { serverId, guestId };
}

/** Drop a server's link. Proxmox and the guest row are untouched. */
export async function unlinkServer(
  serverId: string
): Promise<{ serverId: string }> {
  const session = await manage();
  const unlinked = await db.transaction(async (tx) => {
    const server = await lockServer(tx, serverId);
    if (!server.proxmoxGuestId) refuse("proxmoxNotLinked");
    const guest = await findGuest(tx, server.proxmoxGuestId);
    await tx
      .update(servers)
      .set({ proxmoxGuestId: null })
      .where(eq(servers.id, serverId));
    return { server, guest };
  });
  await recordActivity({
    actorId: session.user.id,
    action: "server.proxmoxUnlinked",
    entityType: "server",
    entityId: serverId,
    data: { server: unlinked.server.name, ...guestData(unlinked.guest) },
  });
  return { serverId };
}

/**
 * "Update address": set an IP host to the linked guest's one config address,
 * through updateServer (which clears the pinned host key and records the
 * change). A DNS host is never replaced with an IP.
 */
export async function updateServerAddressFromGuest(
  serverId: string
): Promise<ActionResponse> {
  await manage();
  const [server] = await db
    .select({ host: servers.host, proxmoxGuestId: servers.proxmoxGuestId })
    .from(servers)
    .where(eq(servers.id, serverId))
    .limit(1);
  if (!server) return refuse("proxmoxServerNotFound");
  if (!server.proxmoxGuestId) return refuse("proxmoxNotLinked");
  if (isIP(server.host.trim()) !== 4) return refuse("proxmoxAddressNotIp");
  const guest = await findGuest(db, server.proxmoxGuestId);
  if (guest.missingSince) return refuse("proxmoxGuestMissing");
  const config = guest.addresses.filter((a) => a.source === "config");
  const [only] = config;
  if (config.length !== 1 || !only) return refuse("proxmoxNoConfigAddress");
  return updateServer(serverId, { host: only.address });
}
