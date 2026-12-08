import { eq } from "drizzle-orm";
import {
  type AccessScope,
  accessScopeFromSession,
  requireOrgPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { changedFields } from "@/lib/activity-diff";
import {
  bestEffort,
  serverNameOf,
  tunnelNameOf,
  zoneNameOf,
} from "@/lib/activity-names";
import { viaActivityData } from "@/lib/activity-via";
import { db } from "@/lib/db";
import { one } from "@/lib/db/one";
import {
  type CloudflareZone,
  cloudflareZones,
  type NewCloudflareZone,
  type NewTunnel,
  type SafeCloudflareZone,
  servers,
  type Tunnel,
  type TunnelWithContext,
  tunnels,
} from "@/lib/db/schema";
import { DOMAIN_ERRORS, pgErrorCode } from "@/lib/domains/errors";
import { getAccountRowId } from "@/lib/domains/repository";
import { decryptNullable, decryptSecret, encryptSecret } from "@/lib/secrets";
import { toSafeServer } from "@/lib/server-view";
import { sshTarget } from "@/lib/ssh-connect";
import {
  checkDnsRecord,
  cnameTarget,
  createCnameRecord,
  type DnsCheck,
  deleteDnsRecord,
  findDnsRecord,
  verifyZoneAccess,
} from "@/lib/tunnels/cloudflare";
import { addExternalNetwork } from "@/lib/tunnels/compose";
import {
  addRoute,
  formatOrigin,
  type IngressRoute,
  parseIngress,
  removeRoute,
} from "@/lib/tunnels/ingress";
import {
  applyStack,
  assertConfigApplied,
  commitStagedFile,
  composeFilePath,
  configFilePath,
  containerNetworks,
  containerState,
  discardStagedFile,
  listContainers,
  probeTunnelHealth,
  readRemoteText,
  restoreBackup,
  type SshCreds,
  stageRemoteText,
  tunnelImage,
  validateCompose,
  validateIngressFile,
  waitForTunnelHealth,
  writeRemoteTextAtomically,
} from "@/lib/tunnels/remote";
import type { ActionResponse } from "@/lib/types";
import {
  cloudflareZoneInputSchema,
  cloudflareZoneUpdateSchema,
  tunnelHostnameSchema,
  tunnelInputSchema,
  tunnelRouteInputSchema,
  tunnelUpdateSchema,
} from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import { loadCloudflareAccount } from "@/server/services/cloudflare-account";
import { requireStrongOrgPermissionIn } from "@/server/services/database-actor";

// Admin-managed Cloudflare Tunnel subdomains. Everything here is admin-only:
// publishing or withdrawing a hostname changes what the public internet can
// reach, which is a wider blast radius than any other action in this Menara.
//
// The division of labour: lib/tunnels/ingress and lib/tunnels/compose edit YAML
// (pure, unit-tested), lib/tunnels/remote moves bytes and runs commands, and
// lib/tunnels/cloudflare talks DNS. This file is the ordering and the recovery.

// Org rights: reading is the weak tunnel:read; managing is the strong
// tunnel:manage. The `…For(scope)` cores are the agent actions' too: the UI's
// strong sign-in, an agent's strong approval for a change or its strong-read
// grant for a probe.
const READ = { tunnel: ["read"] } as const;
const MANAGE = { tunnel: ["manage"] } as const;

/**
 * A refusal as the tunnel pages answer it: its words, and its code (with the
 * values that word it) for the agent actions.
 */
function refusal(
  code: string,
  message: string,
  params?: Record<string, string | number>
): { success: false; message: string; code: string } {
  return { success: false, message, code, ...(params && { params }) };
}

// =========================
// Zones
// =========================

function cloudflareNotConfigured(): never {
  throw new CodedHTTPException(
    409,
    "cloudflareNotConfigured",
    DOMAIN_ERRORS.cloudflareNotConfigured
  );
}

// A zone's DNS calls use its own token when it has one, else the Cloudflare
// account's (which also covers DNS). Decrypted for the call only: never
// logged or returned.
// The account-token fallback lets the tunnel:manage/read paths (loadTunnel)
// act with the account token, which is otherwise reached only behind
// server:manage (the Cloudflare page). It assumes tunnel:manage and
// tunnel:read are held only by roles that also hold server:manage (admin,
// infra). Observer is the exception today: it holds tunnel:read without
// server:manage, and its paths (getTunnelRoutes, getOriginCandidates) only
// read DNS with the token. Revisit this before a tunnel permission goes to
// any other role, or before a tunnel:read path writes.
async function zoneApiToken(stored: string | null): Promise<string> {
  if (stored) return decryptSecret(stored);
  const account = await loadCloudflareAccount();
  if (!account) cloudflareNotConfigured();
  return account.creds.apiToken;
}

function toSafeZone(row: CloudflareZone): SafeCloudflareZone {
  const { apiToken, ...rest } = row;
  return { ...rest, hasToken: !!apiToken };
}

export async function getCloudflareZones(): Promise<SafeCloudflareZone[]> {
  return getCloudflareZonesFor(await accessScopeFromSession());
}

/** getCloudflareZones for an explicit scope. */
export async function getCloudflareZonesFor(
  scope: AccessScope
): Promise<SafeCloudflareZone[]> {
  requireOrgPermissionIn(scope, READ);
  const rows = await db
    .select()
    .from(cloudflareZones)
    .orderBy(cloudflareZones.name);
  return rows.map(toSafeZone);
}

export async function createCloudflareZone(
  data: NewCloudflareZone
): Promise<ActionResponse<{ id: string }>> {
  return createCloudflareZoneFor(await accessScopeFromSession(), data);
}

/** createCloudflareZone for an explicit scope: a strong write. */
export async function createCloudflareZoneFor(
  scope: AccessScope,
  data: NewCloudflareZone,
  via?: WriteVia
): Promise<ActionResponse<{ id: string }>> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  const parsed = cloudflareZoneInputSchema.safeParse(data);
  if (!parsed.success) return refusal("invalidInput", t("invalidInput"));
  const { apiToken, ...zone } = parsed.data;
  // Without its own token the zone relies on the account's.
  if (!apiToken && !(await getAccountRowId())) cloudflareNotConfigured();

  try {
    const created = one(
      await db
        .insert(cloudflareZones)
        .values({
          ...zone,
          apiToken: apiToken ? encryptSecret(apiToken) : null,
        })
        .returning(),
      "cloudflare zone"
    );
    // Display fields only: never the token.
    await recordActivity({
      actorId: scope.userId,
      action: "cloudflareZone.created",
      entityType: "cloudflareZone",
      entityId: created.id,
      data: {
        zone: created.name,
        zoneId: created.zoneId,
        hasOwnToken: String(!!apiToken),
        ...viaActivityData(via),
      },
    });
    return {
      success: true,
      message: t("zoneCreated"),
      data: { id: created.id },
    };
  } catch (error) {
    console.error("Failed to create Cloudflare zone:", error);
    return refusal("zoneCreateFailed", t("zoneCreateFailed"));
  }
}

export async function updateCloudflareZone(
  id: string,
  data: Partial<NewCloudflareZone>
): Promise<ActionResponse> {
  return updateCloudflareZoneFor(await accessScopeFromSession(), id, data);
}

/** updateCloudflareZone for an explicit scope: a strong write. */
export async function updateCloudflareZoneFor(
  scope: AccessScope,
  id: string,
  data: Partial<NewCloudflareZone>,
  via?: WriteVia
): Promise<ActionResponse> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  const parsed = cloudflareZoneUpdateSchema.safeParse(data);
  if (!parsed.success) return refusal("invalidInput", t("invalidInput"));

  // For the activity diff only: a failed read never blocks the update.
  const before = await bestEffort(async () => {
    const [row] = await db
      .select({ name: cloudflareZones.name, zoneId: cloudflareZones.zoneId })
      .from(cloudflareZones)
      .where(eq(cloudflareZones.id, id))
      .limit(1);
    return row;
  }, undefined);

  // Empty/omitted apiToken means "keep the stored one" — drop it from the set.
  const patch = { ...parsed.data };
  if (patch.apiToken) patch.apiToken = encryptSecret(patch.apiToken);
  else delete patch.apiToken;

  try {
    const [updated] = await db
      .update(cloudflareZones)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(cloudflareZones.id, id))
      .returning();
    if (!updated) return refusal("zoneNotFound", t("zoneNotFound"));
    if (before) {
      const changes = changedFields(
        { ...before, apiToken: null as string | null },
        {
          name: parsed.data.name,
          zoneId: parsed.data.zoneId,
          apiToken: parsed.data.apiToken ? "changed" : undefined,
        },
        { show: ["name", "zoneId"], secret: ["apiToken"] }
      );
      if (Object.keys(changes).length > 0) {
        await recordActivity({
          actorId: scope.userId,
          action: "cloudflareZone.updated",
          entityType: "cloudflareZone",
          entityId: id,
          data: { zone: updated.name, ...changes, ...viaActivityData(via) },
        });
      }
    }
    return { success: true, message: t("zoneUpdated") };
  } catch (error) {
    console.error(`Failed to update Cloudflare zone ${id}:`, error);
    return refusal("zoneUpdateFailed", t("zoneUpdateFailed"));
  }
}

export async function deleteCloudflareZone(
  id: string
): Promise<ActionResponse> {
  return deleteCloudflareZoneFor(await accessScopeFromSession(), id);
}

/** deleteCloudflareZone for an explicit scope: a strong write. */
export async function deleteCloudflareZoneFor(
  scope: AccessScope,
  id: string,
  via?: WriteVia
): Promise<ActionResponse> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  try {
    const name = await zoneNameOf(id);
    const deleted = await db
      .delete(cloudflareZones)
      .where(eq(cloudflareZones.id, id))
      .returning({ id: cloudflareZones.id });
    if (deleted.length > 0) {
      await recordActivity({
        actorId: scope.userId,
        action: "cloudflareZone.deleted",
        entityType: "cloudflareZone",
        entityId: id,
        data: { zone: name, ...viaActivityData(via) },
      });
    }
    return { success: true, message: t("zoneDeleted") };
  } catch (error) {
    // The FK is ON DELETE RESTRICT: a zone still backing a tunnel cannot go,
    // because its token is what publishes that tunnel's hostnames.
    console.error(`Failed to delete Cloudflare zone ${id}:`, error);
    return refusal(
      // 23503: a tunnel still uses the zone.
      pgErrorCode(error) === "23503" ? "zoneInUse" : "zoneDeleteFailed",
      t("zoneDeleteFailed")
    );
  }
}

/**
 * Probe a token without persisting it — mirrors testServerConnection. In edit
 * mode the token may be omitted, in which case the stored one is loaded by id;
 * a zone without its own token is tested with the Cloudflare account's.
 */
export async function testCloudflareZone(input: {
  zoneId: string;
  apiToken?: string;
  id?: string;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  return testCloudflareZoneFor(await accessScopeFromSession(), input);
}

/**
 * testCloudflareZone for an explicit scope: a strong read (a probe that
 * stores nothing; an agent runs it under its strong-read grant).
 */
export async function testCloudflareZoneFor(
  scope: AccessScope,
  input: {
    zoneId: string;
    apiToken?: string;
    id?: string;
  },
  via?: WriteVia
): Promise<{ ok: true } | { ok: false; message: string }> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "read");
  const t = await getServerTranslator("actionErrors");

  let apiToken = input.apiToken?.trim();
  if (!apiToken && input.id) {
    const [row] = await db
      .select({ apiToken: cloudflareZones.apiToken })
      .from(cloudflareZones)
      .where(eq(cloudflareZones.id, input.id))
      .limit(1);
    if (!row) return { ok: false, message: t("zoneNotFound") };
    if (row.apiToken) apiToken = decryptSecret(row.apiToken);
  }
  // A zone without its own token is tested with the account's.
  if (!apiToken) {
    apiToken = (await loadCloudflareAccount())?.creds.apiToken;
  }
  if (!apiToken) return { ok: false, message: t("zoneTokenRequiredForTest") };

  try {
    await verifyZoneAccess({ zoneId: input.zoneId.trim(), apiToken });
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

// =========================
// Tunnels
// =========================

export async function getTunnels(): Promise<TunnelWithContext[]> {
  return getTunnelsFor(await accessScopeFromSession());
}

/** getTunnels for an explicit scope. */
export async function getTunnelsFor(
  scope: AccessScope
): Promise<TunnelWithContext[]> {
  requireOrgPermissionIn(scope, READ);
  const rows = await db
    .select()
    .from(tunnels)
    .innerJoin(servers, eq(tunnels.serverId, servers.id))
    .innerJoin(cloudflareZones, eq(tunnels.zoneId, cloudflareZones.id))
    .orderBy(tunnels.name);

  return rows.map((row) => {
    const zone = row.cloudflare_zones;
    return {
      ...row.tunnels,
      server: toSafeServer(row.servers),
      zone: { id: zone.id, name: zone.name, zoneId: zone.zoneId },
    };
  });
}

export async function getTunnel(id: string): Promise<TunnelWithContext | null> {
  return getTunnelFor(await accessScopeFromSession(), id);
}

/** getTunnel for an explicit scope. */
export async function getTunnelFor(
  scope: AccessScope,
  id: string
): Promise<TunnelWithContext | null> {
  requireOrgPermissionIn(scope, READ);
  const [row] = await db
    .select()
    .from(tunnels)
    .innerJoin(servers, eq(tunnels.serverId, servers.id))
    .innerJoin(cloudflareZones, eq(tunnels.zoneId, cloudflareZones.id))
    .where(eq(tunnels.id, id))
    .limit(1);
  if (!row) return null;
  const zone = row.cloudflare_zones;
  return {
    ...row.tunnels,
    server: toSafeServer(row.servers),
    zone: { id: zone.id, name: zone.name, zoneId: zone.zoneId },
  };
}

export async function createTunnel(
  data: NewTunnel
): Promise<ActionResponse<{ id: string }>> {
  return createTunnelFor(await accessScopeFromSession(), data);
}

/** createTunnel for an explicit scope: a strong write. */
export async function createTunnelFor(
  scope: AccessScope,
  data: NewTunnel,
  via?: WriteVia
): Promise<ActionResponse<{ id: string }>> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  const parsed = tunnelInputSchema.safeParse(data);
  if (!parsed.success) return refusal("invalidInput", t("invalidInput"));

  try {
    const created = one(
      await db.insert(tunnels).values(parsed.data).returning(),
      "tunnel"
    );
    await recordActivity({
      actorId: scope.userId,
      action: "tunnel.created",
      entityType: "tunnel",
      entityId: created.id,
      data: {
        tunnel: created.name,
        tunnelId: created.tunnelId,
        server: await serverNameOf(created.serverId),
        zone: await zoneNameOf(created.zoneId),
        stackDir: created.stackDir,
        ...viaActivityData(via),
      },
    });
    return {
      success: true,
      message: t("tunnelCreated"),
      data: { id: created.id },
    };
  } catch (error) {
    console.error("Failed to register tunnel:", error);
    return refusal("tunnelCreateFailed", t("tunnelCreateFailed"));
  }
}

export async function updateTunnel(
  id: string,
  data: Partial<NewTunnel>
): Promise<ActionResponse> {
  return updateTunnelFor(await accessScopeFromSession(), id, data);
}

/** updateTunnel for an explicit scope: a strong write. */
export async function updateTunnelFor(
  scope: AccessScope,
  id: string,
  data: Partial<NewTunnel>,
  via?: WriteVia
): Promise<ActionResponse> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  const parsed = tunnelUpdateSchema.safeParse(data);
  if (!parsed.success) return refusal("invalidInput", t("invalidInput"));

  // For the activity diff only: a failed read never blocks the update.
  const before = await bestEffort(async () => {
    const [row] = await db
      .select()
      .from(tunnels)
      .where(eq(tunnels.id, id))
      .limit(1);
    return row;
  }, undefined);

  try {
    const [updated] = await db
      .update(tunnels)
      .set({ ...parsed.data, updatedAt: new Date() })
      .where(eq(tunnels.id, id))
      .returning();
    if (!updated) return refusal("tunnelNotFound", t("tunnelNotFound"));
    if (before) {
      // The server and zone are ids: listed as changed, not shown.
      const changes = changedFields(before, parsed.data, {
        show: ["name", "tunnelId", "stackDir", "configPath", "containerName"],
        secret: [],
      });
      if (Object.keys(changes).length > 0) {
        await recordActivity({
          actorId: scope.userId,
          action: "tunnel.updated",
          entityType: "tunnel",
          entityId: id,
          data: { tunnel: updated.name, ...changes, ...viaActivityData(via) },
        });
      }
    }
    return { success: true, message: t("tunnelUpdated") };
  } catch (error) {
    console.error(`Failed to update tunnel ${id}:`, error);
    return refusal("tunnelUpdateFailed", t("tunnelUpdateFailed"));
  }
}

/**
 * Forget a tunnel. Only the registration is removed — the tunnel keeps running
 * and keeps serving every hostname in its config, because this Menara is not
 * where that config lives. Withdraw the routes first if that is the intent.
 */
export async function deleteTunnel(id: string): Promise<ActionResponse> {
  return deleteTunnelFor(await accessScopeFromSession(), id);
}

/** deleteTunnel for an explicit scope: a strong write. */
export async function deleteTunnelFor(
  scope: AccessScope,
  id: string,
  via?: WriteVia
): Promise<ActionResponse> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  try {
    const name = await tunnelNameOf(id);
    const deleted = await db
      .delete(tunnels)
      .where(eq(tunnels.id, id))
      .returning({ id: tunnels.id });
    if (deleted.length > 0) {
      await recordActivity({
        actorId: scope.userId,
        action: "tunnel.deleted",
        entityType: "tunnel",
        entityId: id,
        data: { tunnel: name, ...viaActivityData(via) },
      });
    }
    return { success: true, message: t("tunnelDeleted") };
  } catch (error) {
    console.error(`Failed to delete tunnel ${id}:`, error);
    return refusal("tunnelDeleteFailed", t("tunnelDeleteFailed"));
  }
}

// =========================
// Routes
// =========================

// A tunnel plus the two credentials acting on it needs: SSH to its host and the
// zone's Cloudflare token, both decrypted. Never returned to a client.
type LoadedTunnel = {
  tunnel: Tunnel;
  creds: SshCreds;
  zone: { zoneId: string; apiToken: string; name: string };
};

async function loadTunnel(id: string): Promise<LoadedTunnel | null> {
  const [row] = await db
    .select()
    .from(tunnels)
    .innerJoin(servers, eq(tunnels.serverId, servers.id))
    .innerJoin(cloudflareZones, eq(tunnels.zoneId, cloudflareZones.id))
    .where(eq(tunnels.id, id))
    .limit(1);
  if (!row) return null;
  return {
    tunnel: row.tunnels,
    creds: sshTarget({
      ...row.servers,
      password: decryptNullable(row.servers.password),
    }),
    zone: {
      zoneId: row.cloudflare_zones.zoneId,
      apiToken: await zoneApiToken(row.cloudflare_zones.apiToken),
      name: row.cloudflare_zones.name,
    },
  };
}

/** A tunnel that did not come back up, and whether its file was restored. */
function applyFailed(
  t: (key: string, values?: Record<string, string | number>) => string,
  error: unknown,
  restored: boolean
) {
  const params = {
    detail: error instanceof Error ? error.message : String(error),
    rollback: restored ? t("routeRolledBack") : t("routeRollbackFailed"),
  };
  return refusal("routeApplyFailed", t("routeApplyFailed", params), params);
}

export type RouteRow = IngressRoute & {
  dns: DnsCheck;
  // State of the origin container, or null when the origin is not a container
  // this Menara can address (a bare IP, a unix socket, `hello_world`).
  origin: IngressRoute["origin"];
  originState: "running" | "stopped" | "not-found" | "unknown";
  // False when cloudflared shares no Docker network with the origin container,
  // which produces a 502 at the edge that reads like a broken application.
  reachable: boolean | null;
};

export type TunnelRoutesView = {
  routes: RouteRow[];
  containerState: "running" | "stopped" | "not-found";
  // Whether cloudflared is currently serving. Null when the container is not
  // running, so there is nothing to ask.
  ready: boolean | null;
  // Set when the host could not be reached at all; the table renders the
  // message instead of an empty ingress, so a dead SSH link never looks like a
  // tunnel with no hostnames.
  error?: string;
};

/**
 * The ingress table of one tunnel, read from its config.yml on the host and
 * annotated with what Menara can verify about each route.
 *
 * Nothing here is cached in the database on purpose: the file is the source of
 * truth, so a route added by hand on the server shows up here, and one deleted
 * by hand disappears — neither can leave this view showing a fiction.
 */
export async function getTunnelRoutes(id: string): Promise<TunnelRoutesView> {
  return getTunnelRoutesFor(await accessScopeFromSession(), id);
}

/** getTunnelRoutes for an explicit scope. */
export async function getTunnelRoutesFor(
  scope: AccessScope,
  id: string
): Promise<TunnelRoutesView> {
  requireOrgPermissionIn(scope, READ);
  const loaded = await loadTunnel(id);
  if (!loaded) return { routes: [], containerState: "not-found", ready: null };
  const { tunnel, creds, zone } = loaded;

  let source: string;
  let state: "running" | "stopped" | "not-found";
  let ready: boolean | null = null;
  let tunnelNets: string[] = [];
  try {
    source = await readRemoteText(creds, configFilePath(tunnel));
    state = await containerState(creds, tunnel.containerName);
    if (state === "running") {
      tunnelNets = await containerNetworks(creds, tunnel.containerName);
    }
  } catch (error) {
    return {
      routes: [],
      containerState: "not-found",
      ready: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let parsed: IngressRoute[];
  try {
    parsed = parseIngress(source);
  } catch (error) {
    return {
      routes: [],
      containerState: state,
      ready: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const containers = await listContainers(creds).catch(() => []);
  const byName = new Map(containers.map((c) => [c.name, c]));

  const routes = await Promise.all(
    parsed.map(async (route): Promise<RouteRow> => {
      const container = route.origin
        ? byName.get(route.origin.host)
        : undefined;
      return {
        ...route,
        dns: await checkDnsRecord(zone, {
          name: route.hostname,
          tunnelId: tunnel.tunnelId,
        }),
        originState: route.origin
          ? (container?.state ?? "not-found")
          : "unknown",
        // null = not knowable here (the origin isn't a container on this host,
        // or the tunnel container is down so it has no networks to compare).
        reachable:
          container && tunnelNets.length > 0
            ? container.networks.some((n) => tunnelNets.includes(n))
            : null,
      };
    })
  );

  if (state === "running") {
    ready = await probeTunnelHealth(creds, tunnel.containerName)
      .then((health) => health.healthy)
      .catch(() => null);
  }

  return { routes, containerState: state, ready };
}

/** Containers on the tunnel's host, for the origin picker in the add dialog. */
export async function getOriginCandidates(id: string) {
  return getOriginCandidatesFor(await accessScopeFromSession(), id);
}

/** getOriginCandidates for an explicit scope. */
export async function getOriginCandidatesFor(scope: AccessScope, id: string) {
  requireOrgPermissionIn(scope, READ);
  const loaded = await loadTunnel(id);
  if (!loaded) return [];
  try {
    const [containers, tunnelNets] = await Promise.all([
      listContainers(loaded.creds),
      containerNetworks(loaded.creds, loaded.tunnel.containerName).catch(
        (): string[] => []
      ),
    ]);
    return containers
      .filter((c) => c.name !== loaded.tunnel.containerName)
      .map((c) => ({
        ...c,
        // Pre-computed so the dialog can warn before the operator submits,
        // rather than after a failed preflight.
        reachable: c.networks.some((n) => tunnelNets.includes(n)),
      }));
  } catch (error) {
    console.error(`Failed to list containers for tunnel ${id}:`, error);
    return [];
  }
}

/**
 * Publish a hostname: edit ingress, apply, then create the DNS record.
 *
 * The order is deliberately the reverse of the manual runbook. Creating the
 * CNAME first would make the hostname resolve while nothing serves it, and
 * Cloudflare answers that with error 1016 — a live, broken hostname. Ingress
 * without DNS is the harmless failure: nothing resolves, nothing is wrong.
 *
 * Every step before the `mv` is reversible by doing nothing. After it, a failed
 * apply restores the backup and re-applies, so the tunnel never stays on a
 * configuration that was rejected at runtime.
 */
export async function createTunnelRoute(input: {
  tunnelId: string;
  label: string;
  originHost: string;
  originPort: number;
}): Promise<ActionResponse<{ hostname: string }>> {
  return createTunnelRouteFor(await accessScopeFromSession(), input);
}

/** createTunnelRoute for an explicit scope: a strong write. */
export async function createTunnelRouteFor(
  scope: AccessScope,
  input: {
    tunnelId: string;
    label: string;
    originHost: string;
    originPort: number;
  },
  via?: WriteVia
): Promise<ActionResponse<{ hostname: string }>> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  const parsed = tunnelRouteInputSchema.safeParse(input);
  if (!parsed.success) {
    return refusal(
      "invalidInput",
      parsed.error.issues[0]?.message ?? t("invalidInput")
    );
  }
  const { tunnelId, label, originHost, originPort } = parsed.data;

  const loaded = await loadTunnel(tunnelId);
  if (!loaded) return refusal("tunnelNotFound", t("tunnelNotFound"));
  const { tunnel, creds, zone } = loaded;
  const hostname = `${label}.${zone.name}`;
  const configPath = configFilePath(tunnel);

  try {
    // --- Preflight: everything that can say no before anything is written ---
    const originStatus = await containerState(creds, originHost);
    if (originStatus === "not-found") {
      return refusal(
        "routeOriginNotFound",
        t("routeOriginNotFound", { originHost }),
        { originHost }
      );
    }
    if (originStatus !== "running") {
      return refusal(
        "routeOriginNotRunning",
        t("routeOriginNotRunning", { originHost }),
        { originHost }
      );
    }

    const [originNets, tunnelNets] = await Promise.all([
      containerNetworks(creds, originHost),
      containerNetworks(creds, tunnel.containerName),
    ]);
    if (!originNets.some((n) => tunnelNets.includes(n))) {
      const shared = {
        originHost,
        container: tunnel.containerName,
        network: originNets[0] ?? "?",
      };
      return refusal(
        "routeNoSharedNetwork",
        t("routeNoSharedNetwork", shared),
        shared
      );
    }

    const existingRecord = await findDnsRecord(zone, hostname);
    if (
      existingRecord &&
      existingRecord.content !== cnameTarget(tunnel.tunnelId)
    ) {
      const taken = { hostname, content: existingRecord.content };
      return refusal("routeDnsTaken", t("routeDnsTaken", taken), taken);
    }

    // --- Edit, validated by cloudflared itself before it goes live ---
    const source = await readRemoteText(creds, configPath);
    const next = addRoute(source, {
      hostname,
      service: formatOrigin(originHost, originPort),
    });

    const image = await tunnelImage(creds, tunnel.containerName);
    const staged = await stageRemoteText(creds, configPath, next);
    try {
      await validateIngressFile(creds, { image, filePath: staged });
    } catch (error) {
      await discardStagedFile(creds, configPath);
      throw error;
    }
    await commitStagedFile(creds, configPath);

    // --- Apply, and put the old config back if the tunnel won't come up ---
    try {
      await applyStack(creds, tunnel.stackDir);
      // Assert the apply had an EFFECT before trusting the readiness probe: a
      // container that was never recreated stays healthy while still serving
      // the previous ingress, which would make this report a success it has
      // not earned.
      await assertConfigApplied(creds, {
        containerName: tunnel.containerName,
        configPath,
      });
      const health = await waitForTunnelHealth(creds, tunnel.containerName);
      if (!health.healthy) throw new Error(health.detail);
    } catch (error) {
      const restored = await restoreBackup(creds, configPath).catch(
        () => false
      );
      if (restored)
        await applyStack(creds, tunnel.stackDir).catch(() => undefined);
      return applyFailed(t, error, restored);
    }

    // --- DNS last: now that something is actually serving the hostname ---
    if (!existingRecord) {
      await createCnameRecord(zone, {
        name: hostname,
        tunnelId: tunnel.tunnelId,
        comment: `Managed by Menara — ${tunnel.name}`,
      });
    }

    await recordActivity({
      actorId: scope.userId,
      action: "tunnel.route.created",
      entityType: "tunnel",
      entityId: tunnel.id,
      data: {
        hostname,
        origin: formatOrigin(originHost, originPort),
        tunnel: tunnel.name,
        ...viaActivityData(via),
      },
    });
    return {
      success: true,
      message: t("routeCreated", { hostname }),
      data: { hostname },
    };
  } catch (error) {
    console.error(`Failed to publish ${hostname}:`, error);
    return refusal(
      "routeCreateFailed",
      error instanceof Error ? error.message : t("routeCreateFailed")
    );
  }
}

/**
 * Withdraw a hostname: remove the ingress rule and apply, THEN delete the DNS
 * record.
 *
 * This order is not interchangeable. A record left pointing at a tunnel that no
 * longer routes the hostname makes Cloudflare answer error 1016 instead of
 * simply not resolving — an orphan that looks alive. Removing DNS first would
 * leave the reverse: a window where the route still serves traffic nobody can
 * reach, which is harmless but pointless.
 */
export async function deleteTunnelRoute(input: {
  tunnelId: string;
  hostname: string;
}): Promise<ActionResponse> {
  return deleteTunnelRouteFor(await accessScopeFromSession(), input);
}

/** deleteTunnelRoute for an explicit scope: a strong write. */
export async function deleteTunnelRouteFor(
  scope: AccessScope,
  input: {
    tunnelId: string;
    hostname: string;
  },
  via?: WriteVia
): Promise<ActionResponse> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");
  const hostname = tunnelHostnameSchema.safeParse(input.hostname);
  if (!hostname.success) return refusal("invalidInput", t("invalidInput"));

  const loaded = await loadTunnel(input.tunnelId);
  if (!loaded) return refusal("tunnelNotFound", t("tunnelNotFound"));
  const { tunnel, creds, zone } = loaded;
  const configPath = configFilePath(tunnel);

  try {
    const source = await readRemoteText(creds, configPath);
    const next = removeRoute(source, hostname.data);

    const image = await tunnelImage(creds, tunnel.containerName);
    const staged = await stageRemoteText(creds, configPath, next);
    try {
      await validateIngressFile(creds, { image, filePath: staged });
    } catch (error) {
      await discardStagedFile(creds, configPath);
      throw error;
    }
    await commitStagedFile(creds, configPath);

    try {
      await applyStack(creds, tunnel.stackDir);
      // Assert the apply had an EFFECT before trusting the readiness probe: a
      // container that was never recreated stays healthy while still serving
      // the previous ingress, which would make this report a success it has
      // not earned.
      await assertConfigApplied(creds, {
        containerName: tunnel.containerName,
        configPath,
      });
      const health = await waitForTunnelHealth(creds, tunnel.containerName);
      if (!health.healthy) throw new Error(health.detail);
    } catch (error) {
      const restored = await restoreBackup(creds, configPath).catch(
        () => false
      );
      if (restored)
        await applyStack(creds, tunnel.stackDir).catch(() => undefined);
      return applyFailed(t, error, restored);
    }

    // The ingress is gone, so the record can only produce a 1016 from here on.
    // A failure to delete it leaves exactly that, so it is reported rather than
    // swallowed — but the route itself is already withdrawn either way.
    const record = await findDnsRecord(zone, hostname.data);
    if (record) await deleteDnsRecord(zone, record.id);

    await recordActivity({
      actorId: scope.userId,
      action: "tunnel.route.deleted",
      entityType: "tunnel",
      entityId: tunnel.id,
      data: {
        hostname: hostname.data,
        tunnel: tunnel.name,
        ...viaActivityData(via),
      },
    });
    return {
      success: true,
      message: t("routeDeleted", { hostname: hostname.data }),
    };
  } catch (error) {
    console.error(`Failed to withdraw ${input.hostname}:`, error);
    return refusal(
      "routeDeleteFailed",
      error instanceof Error ? error.message : t("routeDeleteFailed")
    );
  }
}

/**
 * Attach the tunnel container to one more application network.
 *
 * The step a new application always needs: each app stack owns its own Docker
 * network, and an ingress rule pointing at a container cloudflared cannot reach
 * answers 502 from the edge — which reads like a broken application rather than
 * a routing gap. Offered when the preflight network check fails.
 */
export async function attachTunnelNetwork(input: {
  tunnelId: string;
  network: string;
}): Promise<ActionResponse> {
  return attachTunnelNetworkFor(await accessScopeFromSession(), input);
}

/** attachTunnelNetwork for an explicit scope: a strong write. */
export async function attachTunnelNetworkFor(
  scope: AccessScope,
  input: {
    tunnelId: string;
    network: string;
  },
  via?: WriteVia
): Promise<ActionResponse> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const t = await getServerTranslator("actionErrors");

  const loaded = await loadTunnel(input.tunnelId);
  if (!loaded) return refusal("tunnelNotFound", t("tunnelNotFound"));
  const { tunnel, creds } = loaded;
  const composePath = composeFilePath(tunnel.stackDir);

  try {
    const source = await readRemoteText(creds, composePath);
    const next = addExternalNetwork(source, {
      containerName: tunnel.containerName,
      realName: input.network,
    });
    if (next === source) {
      return { success: true, message: t("networkAlreadyAttached") };
    }

    await writeRemoteTextAtomically(creds, composePath, next, {
      keepBackup: true,
    });
    try {
      await validateCompose(creds, tunnel.stackDir);
      await applyStack(creds, tunnel.stackDir);
      // Same assertion as the route paths, against the file that changed here:
      // a container still older than the edited compose file is not attached to
      // the new network, however healthy it looks.
      await assertConfigApplied(creds, {
        containerName: tunnel.containerName,
        configPath: composePath,
      });
      const health = await waitForTunnelHealth(creds, tunnel.containerName);
      if (!health.healthy) throw new Error(health.detail);
    } catch (error) {
      const restored = await restoreBackup(creds, composePath).catch(
        () => false
      );
      if (restored)
        await applyStack(creds, tunnel.stackDir).catch(() => undefined);
      return applyFailed(t, error, restored);
    }

    await recordActivity({
      actorId: scope.userId,
      action: "tunnel.network.attached",
      entityType: "tunnel",
      entityId: tunnel.id,
      data: {
        network: input.network,
        tunnel: tunnel.name,
        ...viaActivityData(via),
      },
    });
    return {
      success: true,
      message: t("networkAttached", { network: input.network }),
    };
  } catch (error) {
    console.error(
      `Failed to attach ${input.network} to tunnel ${tunnel.id}:`,
      error
    );
    return refusal(
      "networkAttachFailed",
      error instanceof Error ? error.message : t("networkAttachFailed")
    );
  }
}
