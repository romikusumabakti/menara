import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { type AccessScope, accessScopeFromSession } from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { serverNameOf } from "@/lib/activity-names";
import { viaActivityData } from "@/lib/activity-via";
import { listTunnels } from "@/lib/cloudflare/api";
import {
  DOMAIN_ERRORS,
  type DomainErrorCode,
  pgErrorCode,
} from "@/lib/domains/errors";
import {
  countBindings,
  deleteRemoteTunnel as deleteRow,
  getAccountRowId,
  getRemoteTunnel,
  getRemoteTunnelByCloudflareId,
  getRemoteTunnelByServer,
  insertRemoteTunnel,
  listRemoteTunnels as listRows,
  serverExists,
} from "@/lib/domains/repository";
import { originHostSchema } from "@/lib/domains/validation";
import { uuidSchema } from "@/lib/validation";
import { CodedHTTPException, notFound } from "@/server/errors";
import { callCloudflare } from "@/server/services/cloudflare-account";
import { requireStrongOrgPermissionIn } from "@/server/services/database-actor";

/**
 * Remotely-managed Cloudflare tunnels registered per server (one each). The
 * Menara later edits a registered tunnel's ingress through the API, so a tunnel
 * with a locally managed config is refused. Org `server:manage` throughout (a
 * strong org right): the `…For(scope)` cores are the agent actions' too, the
 * UI's strong sign-in, an agent's strong-read grant for the list or its strong
 * approval for a change.
 */

const SERVER_MANAGE = { server: ["manage"] } as const;

/** The refusals of these cores: their DOMAIN_ERRORS code and status. */
export const REMOTE_TUNNEL_REFUSALS = {
  serverUnknown: 422,
  tunnelUnknown: 422,
  tunnelNotRemote: 422,
  tunnelServerTaken: 409,
  tunnelAlreadyRegistered: 409,
  tunnelBound: 409,
  cloudflareNotConfigured: 409,
} as const satisfies Partial<Record<DomainErrorCode, ContentfulStatusCode>>;

const fail = (code: keyof typeof REMOTE_TUNNEL_REFUSALS): never => {
  throw new CodedHTTPException(
    REMOTE_TUNNEL_REFUSALS[code],
    code,
    DOMAIN_ERRORS[code]
  );
};

export const remoteTunnelInputSchema = z
  .object({
    serverId: uuidSchema,
    tunnelId: z.string().trim().min(1).max(100),
    originHost: originHostSchema.default("localhost"),
  })
  .strict();

export async function listRemoteTunnels() {
  return listRemoteTunnelsFor(await accessScopeFromSession());
}

/** listRemoteTunnels for an explicit scope: a strong read. */
export async function listRemoteTunnelsFor(scope: AccessScope, via?: WriteVia) {
  await requireStrongOrgPermissionIn(scope, SERVER_MANAGE, via, "read");
  return listRows();
}

export async function registerRemoteTunnel(
  input: z.infer<typeof remoteTunnelInputSchema>
) {
  return registerRemoteTunnelFor(await accessScopeFromSession(), input);
}

/** registerRemoteTunnel for an explicit scope: a strong write. */
export async function registerRemoteTunnelFor(
  scope: AccessScope,
  input: z.infer<typeof remoteTunnelInputSchema>,
  via?: WriteVia
) {
  await requireStrongOrgPermissionIn(scope, SERVER_MANAGE, via, "write");
  if (!(await serverExists(input.serverId))) {
    return fail("serverUnknown");
  }
  if (await getRemoteTunnelByServer(input.serverId)) {
    return fail("tunnelServerTaken");
  }

  // The name comes from Cloudflare, never from the client; an id the account
  // does not list is refused.
  const accountRowId = await getAccountRowId();
  if (!accountRowId) return fail("cloudflareNotConfigured");
  const tunnels = await callCloudflare(listTunnels);
  const tunnel = tunnels.find((t) => t.id === input.tunnelId);
  if (!tunnel) return fail("tunnelUnknown");
  // A locally managed tunnel's config would be replaced by Menara's PUT.
  if (!tunnel.remoteConfig) return fail("tunnelNotRemote");
  if (await getRemoteTunnelByCloudflareId(accountRowId, tunnel.id)) {
    return fail("tunnelAlreadyRegistered");
  }

  try {
    const created = await insertRemoteTunnel({
      accountId: accountRowId,
      serverId: input.serverId,
      tunnelId: tunnel.id,
      name: tunnel.name,
      originHost: input.originHost,
    });
    if (created) {
      await recordActivity({
        actorId: scope.userId,
        action: "tunnel.remoteRegistered",
        entityType: "remoteTunnel",
        entityId: created.id,
        data: {
          tunnel: tunnel.name,
          tunnelId: tunnel.id,
          server: await serverNameOf(input.serverId),
          originHost: input.originHost,
          ...viaActivityData(via),
        },
      });
    }
    return created;
  } catch (error) {
    // Two requests raced past the checks above.
    if (pgErrorCode(error) === "23505") {
      return fail("tunnelAlreadyRegistered");
    }
    throw error;
  }
}

export async function deleteRemoteTunnel(id: string) {
  return deleteRemoteTunnelFor(await accessScopeFromSession(), id);
}

/** deleteRemoteTunnel for an explicit scope: a strong write. */
export async function deleteRemoteTunnelFor(
  scope: AccessScope,
  id: string,
  via?: WriteVia
) {
  await requireStrongOrgPermissionIn(scope, SERVER_MANAGE, via, "write");
  const existing = await getRemoteTunnel(id);
  if (!existing) return notFound();
  if ((await countBindings(id)) > 0) return fail("tunnelBound");
  // Read before the delete, for the activity row.
  const server = await serverNameOf(existing.serverId);
  try {
    await deleteRow(id);
    await recordActivity({
      actorId: scope.userId,
      action: "tunnel.remoteDeleted",
      entityType: "remoteTunnel",
      entityId: id,
      data: { tunnel: existing.name, server, ...viaActivityData(via) },
    });
  } catch (error) {
    // A binding appeared after the count.
    if (pgErrorCode(error) === "23503") {
      return fail("tunnelBound");
    }
    throw error;
  }
}
