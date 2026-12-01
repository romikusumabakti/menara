import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { recordActivity } from "@/lib/activity";
import { serverNameOf } from "@/lib/activity-names";
import { requireOrgPermission } from "@/lib/authz";
import { listTunnels } from "@/lib/cloudflare/api";
import { DOMAIN_ERRORS, pgErrorCode } from "@/lib/domains/errors";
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
import { notFound } from "@/server/errors";
import { callCloudflare } from "@/server/services/cloudflare-account";

/**
 * Remotely-managed Cloudflare tunnels registered per server (one each). The
 * Menara later edits a registered tunnel's ingress through the API, so a tunnel
 * with a locally managed config is refused. Org `server:manage` throughout.
 */

const SERVER_MANAGE = { server: ["manage"] } as const;

const fail = (status: 409 | 422, message: string): never => {
  throw new HTTPException(status, { message });
};

export const remoteTunnelInputSchema = z
  .object({
    serverId: uuidSchema,
    tunnelId: z.string().trim().min(1).max(100),
    originHost: originHostSchema.default("localhost"),
  })
  .strict();

export async function listRemoteTunnels() {
  await requireOrgPermission(SERVER_MANAGE);
  return listRows();
}

export async function registerRemoteTunnel(
  input: z.infer<typeof remoteTunnelInputSchema>
) {
  const session = await requireOrgPermission(SERVER_MANAGE);
  if (!(await serverExists(input.serverId))) {
    return fail(422, DOMAIN_ERRORS.serverUnknown);
  }
  if (await getRemoteTunnelByServer(input.serverId)) {
    return fail(409, DOMAIN_ERRORS.tunnelServerTaken);
  }

  // The name comes from Cloudflare, never from the client; an id the account
  // does not list is refused.
  const accountRowId = await getAccountRowId();
  if (!accountRowId) return fail(409, DOMAIN_ERRORS.cloudflareNotConfigured);
  const tunnels = await callCloudflare(listTunnels);
  const tunnel = tunnels.find((t) => t.id === input.tunnelId);
  if (!tunnel) return fail(422, DOMAIN_ERRORS.tunnelUnknown);
  // A locally managed tunnel's config would be replaced by Menara's PUT.
  if (!tunnel.remoteConfig) return fail(422, DOMAIN_ERRORS.tunnelNotRemote);
  if (await getRemoteTunnelByCloudflareId(accountRowId, tunnel.id)) {
    return fail(409, DOMAIN_ERRORS.tunnelAlreadyRegistered);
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
        actorId: session.user.id,
        action: "tunnel.remoteRegistered",
        entityType: "remoteTunnel",
        entityId: created.id,
        data: {
          tunnel: tunnel.name,
          tunnelId: tunnel.id,
          server: await serverNameOf(input.serverId),
          originHost: input.originHost,
        },
      });
    }
    return created;
  } catch (error) {
    // Two requests raced past the checks above.
    if (pgErrorCode(error) === "23505") {
      return fail(409, DOMAIN_ERRORS.tunnelAlreadyRegistered);
    }
    throw error;
  }
}

export async function deleteRemoteTunnel(id: string) {
  const session = await requireOrgPermission(SERVER_MANAGE);
  const existing = await getRemoteTunnel(id);
  if (!existing) return notFound();
  if ((await countBindings(id)) > 0)
    return fail(409, DOMAIN_ERRORS.tunnelBound);
  // Read before the delete, for the activity row.
  const server = await serverNameOf(existing.serverId);
  try {
    await deleteRow(id);
    await recordActivity({
      actorId: session.user.id,
      action: "tunnel.remoteDeleted",
      entityType: "remoteTunnel",
      entityId: id,
      data: { tunnel: existing.name, server },
    });
  } catch (error) {
    // A binding appeared after the count.
    if (pgErrorCode(error) === "23503") {
      return fail(409, DOMAIN_ERRORS.tunnelBound);
    }
    throw error;
  }
}
