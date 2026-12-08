import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type { ActionPermission } from "@/lib/actions/types";
import { redactSecretLines } from "@/lib/assistant/secret-filter";
import type { ActionResponse } from "@/lib/types";
import {
  cloudflareZoneInputSchema,
  cloudflareZoneUpdateSchema,
  tunnelHostnameSchema,
  tunnelInputSchema,
  tunnelRouteInputSchema,
  tunnelUpdateSchema,
  uuidSchema,
} from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import {
  cloudflareAccountInputSchema,
  getCloudflareAccountFor,
  listCloudflareAccessPoliciesFor,
  listCloudflareIdentityProvidersFor,
  listCloudflareTunnelsFor,
  saveCloudflareAccountFor,
  verifyCloudflareAccountFor,
} from "@/server/services/cloudflare-account";
import {
  deleteRemoteTunnelFor,
  listRemoteTunnelsFor,
  REMOTE_TUNNEL_REFUSALS,
  registerRemoteTunnelFor,
  remoteTunnelInputSchema,
} from "@/server/services/remote-tunnels";
import {
  getS3ConnectionLocationFor,
  s3ConnectionEnvironmentOf,
} from "@/server/services/s3-connections";
import {
  attachTunnelNetworkFor,
  createCloudflareZoneFor,
  createTunnelFor,
  createTunnelRouteFor,
  deleteCloudflareZoneFor,
  deleteTunnelFor,
  deleteTunnelRouteFor,
  getCloudflareZonesFor,
  getOriginCandidatesFor,
  getTunnelFor,
  getTunnelRoutesFor,
  getTunnelsFor,
  testCloudflareZoneFor,
  updateCloudflareZoneFor,
  updateTunnelFor,
} from "@/server/services/tunnels";
import { serverAction } from "./servers";
import { newValues, writeViaOf } from "./shared";

// Tunnels, remote tunnels, the Cloudflare account and the S3 location as
// actions (batch 12b), on the scope-taking cores the routes call. Publishing
// or withdrawing a hostname changes what the public internet reaches, so
// managing is the strong org right tunnel:manage (admin, infra) and every
// change waits for its own strong approval; removing a registration, a route,
// a zone or a remote tunnel cannot be undone. The listings of tunnels, their
// routes and zones are the weak tunnel:read. The remote tunnel registry and
// the Cloudflare account are the strong server:manage: their reads (and a
// zone token probe) run under a strong-read grant. API tokens are write-only:
// an approval shows them as changed, no output carries one (zones and the
// account come back as the safe rows, `hasToken` only).

const TUNNEL_READ: ActionPermission = { org: { tunnel: ["read"] } };
const TUNNEL_MANAGE: ActionPermission = { org: { tunnel: ["manage"] } };
const SERVER_MANAGE: ActionPermission = { org: { server: ["manage"] } };
const PROJECT_READ: ActionPermission = { project: { project: ["read"] } };

/**
 * The refusals of the tunnel cores and the Cloudflare account, by code (each
 * is an `actionErrors` key).
 */
export const REFUSALS: Record<string, ContentfulStatusCode> = {
  invalidInput: 422,
  tunnelNotFound: 404,
  zoneNotFound: 404,
  zoneCreateFailed: 502,
  zoneUpdateFailed: 502,
  zoneDeleteFailed: 502,
  zoneInUse: 409,
  tunnelCreateFailed: 502,
  tunnelUpdateFailed: 502,
  tunnelDeleteFailed: 502,
  routeOriginNotFound: 409,
  routeOriginNotRunning: 409,
  routeNoSharedNetwork: 409,
  routeDnsTaken: 409,
  routeApplyFailed: 502,
  routeCreateFailed: 502,
  routeDeleteFailed: 502,
  networkAttachFailed: 502,
  cloudflareApiError: 502,
  cloudflareTokenRequired: 400,
  cloudflareTokenRequiredForAccountChange: 400,
  ...REMOTE_TUNNEL_REFUSALS,
};

/**
 * A core's answer: its data, or its refusal as a coded one (`failed` when the
 * answer names no code the catalog knows). The words pass the secret-line
 * filter: they can carry what a remote command printed.
 */
function unwrap<T>(response: ActionResponse<T>, failed: string): T | undefined {
  if (response.success) return (response as { data?: T }).data;
  const code =
    response.code !== undefined && response.code in REFUSALS
      ? response.code
      : failed;
  const message = redactSecretLines(response.message).text;
  const params = Object.fromEntries(
    Object.entries(response.params ?? {}).map(([key, value]) => [
      key,
      typeof value === "string" ? redactSecretLines(value).text : value,
    ])
  );
  throw new CodedHTTPException(REFUSALS[code] ?? 502, code, message, params);
}

const tunnelRowId = uuidSchema.describe(
  "The registered tunnel's id, from list_tunnels"
);
const zoneRowId = uuidSchema.describe(
  "The zone's id, from list_cloudflare_zones"
);
const apiToken = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .describe(
    "The Cloudflare API token (write-only: never shown or stored in logs)"
  );

const ROUTE_SAFE = { secretLines: ["error", "message", "detail"] } as const;

// --- tunnel reads (tunnel:read) ---------------------------------------------------------

const listTunnels = serverAction({
  id: "tunnels.list",
  mcpName: "list_tunnels",
  mcpTitle: "List the registered tunnels",
  description:
    "List the registered Cloudflare tunnels, by name: id, name, the tunnel's own id, its server and zone, stack directory, config path and container name. Needs tunnel:read.",
  input: z.object({}),
  permission: TUNNEL_READ,
  strong: false,
  risk: "read",
  run: async (scope) => ({ tunnels: await getTunnelsFor(scope) }),
});

const getTunnel = serverAction({
  id: "tunnels.get",
  mcpName: "get_tunnel",
  mcpTitle: "Get a registered tunnel",
  description:
    "One registered tunnel with its server and zone; null when it does not exist. Needs tunnel:read.",
  input: z.object({ id: tunnelRowId }),
  permission: TUNNEL_READ,
  strong: false,
  risk: "read",
  run: async (scope, input) => ({
    tunnel: await getTunnelFor(scope, input.id),
  }),
});

const tunnelRoutes = serverAction({
  id: "tunnels.routes",
  mcpName: "get_tunnel_routes",
  mcpTitle: "Get a tunnel's published hostnames",
  description:
    "The hostnames a tunnel publishes, read from its config.yml on the host over SSH: per route its hostname, origin, whether its DNS record points at the tunnel, the origin container's state and whether the tunnel can reach it; plus the tunnel container's state and whether it is serving. Slow (SSH and the Cloudflare DNS API). When the host cannot be reached the answer carries an error instead of routes. Needs tunnel:read.",
  input: z.object({ id: tunnelRowId }),
  permission: TUNNEL_READ,
  strong: false,
  risk: "read",
  outputFilter: ROUTE_SAFE,
  run: async (scope, input) => getTunnelRoutesFor(scope, input.id),
});

const originCandidates = serverAction({
  id: "tunnels.originCandidates",
  mcpName: "list_tunnel_origin_candidates",
  mcpTitle: "List the containers a tunnel could publish",
  description:
    "The containers on a tunnel's host (over SSH) a hostname could point at: name, state, networks, and whether the tunnel shares a Docker network with it (reachable). Empty when the host cannot be reached. Needs tunnel:read.",
  input: z.object({ id: tunnelRowId }),
  permission: TUNNEL_READ,
  strong: false,
  risk: "read",
  run: async (scope, input) => ({
    candidates: await getOriginCandidatesFor(scope, input.id),
  }),
});

const cloudflareZones = serverAction({
  id: "tunnels.cloudflareZones",
  mcpName: "list_cloudflare_zones",
  mcpTitle: "List the Cloudflare zones",
  description:
    "List the registered Cloudflare zones (the domains hostnames are published under): id, name, Cloudflare's zone id and whether the zone has its own API token (never the token). Needs tunnel:read.",
  input: z.object({}),
  permission: TUNNEL_READ,
  strong: false,
  risk: "read",
  run: async (scope) => ({ zones: await getCloudflareZonesFor(scope) }),
});

const s3ConnectionLocation = serverAction({
  id: "s3.connectionLocation",
  mcpName: "get_s3_connection_location",
  mcpTitle: "Find where an S3 connection's storage lives",
  description:
    "Where an old /storage/<id> link leads: the project key and environment slug of the environment the S3 connection belongs to. Needs project:read on that project; anything else is not found.",
  input: z.object({
    connectionId: uuidSchema.describe("The S3 connection's id"),
  }),
  permission: PROJECT_READ,
  strong: false,
  risk: "read",
  projectOf: async (input) => {
    const environmentId = await s3ConnectionEnvironmentOf(input.connectionId);
    return environmentId ? { environmentId } : null;
  },
  run: async (scope, input) =>
    getS3ConnectionLocationFor(scope, input.connectionId),
});

// --- strong reads (server:manage, tunnel:manage) --------------------------------------

const remoteTunnelsList = serverAction({
  id: "remoteTunnels.list",
  mcpName: "list_remote_tunnels",
  mcpTitle: "List the registered remote tunnels",
  description:
    "List the remotely-managed Cloudflare tunnels registered per server (Menara edits their ingress through the Cloudflare API): id, server, Cloudflare tunnel id, name and origin host. Reads under your strong-read grant; needs server:manage.",
  input: z.object({}),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, _input, ctx) => ({
    remoteTunnels: await listRemoteTunnelsFor(scope, writeViaOf(ctx)),
  }),
});

const getAccount = serverAction({
  id: "cloudflareAccount.get",
  mcpName: "get_cloudflare_account",
  mcpTitle: "Get the Cloudflare account",
  description:
    "The Cloudflare account Menara manages tunnels, Access apps and DNS in: its account id, whether an API token is stored (never the token) and the Access identity provider; null before one is set up. Reads under your strong-read grant; needs server:manage.",
  input: z.object({}),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, _input, ctx) => ({
    account: await getCloudflareAccountFor(scope, writeViaOf(ctx)),
  }),
});

const verifyAccount = serverAction({
  id: "cloudflareAccount.verify",
  mcpName: "verify_cloudflare_account",
  mcpTitle: "Verify the Cloudflare account's token",
  description:
    "Call the Cloudflare API with the stored token: lists tunnels (the Tunnel permission) and reads Access policies (the Access permission) and answers the number of tunnels. Reads under your strong-read grant; needs server:manage.",
  input: z.object({}),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, _input, ctx) =>
    verifyCloudflareAccountFor(scope, writeViaOf(ctx)),
});

const accountTunnels = serverAction({
  id: "cloudflareAccount.tunnels",
  mcpName: "list_cloudflare_account_tunnels",
  mcpTitle: "List the tunnels of the Cloudflare account",
  description:
    "List the tunnels in the Cloudflare account (not only the registered ones): id, name, status and whether the tunnel is remotely managed. Reads under your strong-read grant; needs server:manage.",
  input: z.object({}),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, _input, ctx) => ({
    tunnels: await listCloudflareTunnelsFor(scope, writeViaOf(ctx)),
  }),
});

const accessPolicies = serverAction({
  id: "cloudflareAccount.accessPolicies",
  mcpName: "list_cloudflare_access_policies",
  mcpTitle: "List the Cloudflare Access policies",
  description:
    "List the reusable Cloudflare Access policies of the account: id, name, decision and whether the policy admits everyone. Reads under your strong-read grant; needs server:manage.",
  input: z.object({}),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, _input, ctx) => ({
    policies: await listCloudflareAccessPoliciesFor(scope, writeViaOf(ctx)),
  }),
});

const identityProviders = serverAction({
  id: "cloudflareAccount.identityProviders",
  mcpName: "list_cloudflare_identity_providers",
  mcpTitle: "List the Cloudflare Access identity providers",
  description:
    "List the identity providers of the Cloudflare Access account: id, name and type. Reads under your strong-read grant; needs server:manage.",
  input: z.object({}),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, _input, ctx) => ({
    providers: await listCloudflareIdentityProvidersFor(scope, writeViaOf(ctx)),
  }),
});

const testZone = serverAction({
  id: "tunnels.testCloudflareZone",
  mcpName: "test_cloudflare_zone",
  mcpTitle: "Test a Cloudflare zone's API token",
  description:
    "Check that an API token can reach a zone's DNS, without saving anything: answers ok, or Cloudflare's own message. Omit apiToken to test the stored one of the zone given by id (a zone without its own token is tested with the Cloudflare account's). Reads under your strong-read grant; needs tunnel:manage.",
  input: z.object({
    zoneId: cloudflareZoneInputSchema.shape.zoneId.describe(
      "Cloudflare's zone id (32 hexadecimal characters)"
    ),
    apiToken: apiToken.optional(),
    id: zoneRowId
      .optional()
      .describe("A registered zone's id, to test its stored token"),
  }),
  permission: TUNNEL_MANAGE,
  strong: true,
  risk: "read",
  writeOnlyInputs: ["apiToken"],
  // Cloudflare's or the network's error text: a probe handles a token.
  outputFilter: { secretLines: ["message"] },
  run: async (scope, input, ctx) =>
    testCloudflareZoneFor(scope, input, writeViaOf(ctx)),
});

// --- tunnels (tunnel:manage) --------------------------------------------------------------

const tunnelFields = {
  zoneId: "plain",
  serverId: "plain",
  name: "plain",
  tunnelId: "plain",
  stackDir: "plain",
  configPath: "plain",
  containerName: "plain",
} as const;

const createTunnel = serverAction({
  id: "tunnels.create",
  mcpName: "create_tunnel",
  mcpTitle: "Register a tunnel",
  description:
    "Register a Cloudflare tunnel that already runs on a server: its zone (zoneId is the registered zone's id from list_cloudflare_zones), server, name, the tunnel's own UUID (tunnelId), the absolute stack directory, the config path relative to it and the cloudflared container's name. Stores the registration only; nothing is created or changed on the host. Waits for a strong approval; needs tunnel:manage.",
  input: tunnelInputSchema.extend({
    zoneId: zoneRowId,
    serverId: uuidSchema.describe("The server's id, from list_servers"),
    name: tunnelInputSchema.shape.name.describe("The tunnel's name"),
    tunnelId: tunnelInputSchema.shape.tunnelId.describe(
      "The tunnel's own UUID (the tunnel: key of its config.yml)"
    ),
    stackDir: tunnelInputSchema.shape.stackDir.describe(
      "The absolute directory of the compose stack on the server"
    ),
    configPath: tunnelInputSchema.shape.configPath.describe(
      "The config.yml path relative to the stack directory"
    ),
    containerName: tunnelInputSchema.shape.containerName.describe(
      "The cloudflared container's name"
    ),
  }),
  permission: TUNNEL_MANAGE,
  strong: true,
  risk: "write",
  params: (input) => newValues(input, tunnelFields),
  run: async (scope, input, ctx) => ({
    id: unwrap(
      await createTunnelFor(scope, input, writeViaOf(ctx)),
      "tunnelCreateFailed"
    )?.id,
  }),
});

const updateTunnel = serverAction({
  id: "tunnels.update",
  mcpName: "update_tunnel",
  mcpTitle: "Change a registered tunnel",
  description:
    "Change a tunnel's registration: only the fields you send change (zoneId, serverId, name, tunnelId, stackDir, configPath, containerName; the same meanings as create_tunnel). The host is not touched. Waits for a strong approval; needs tunnel:manage.",
  input: tunnelUpdateSchema.extend({ id: tunnelRowId }),
  permission: TUNNEL_MANAGE,
  strong: true,
  risk: "write",
  idempotent: true,
  params: (input) => ({
    id: input.id,
    ...newValues(input, tunnelFields),
  }),
  run: async (scope, { id, ...data }, ctx) => {
    unwrap(
      await updateTunnelFor(scope, id, data, writeViaOf(ctx)),
      "tunnelUpdateFailed"
    );
    return {};
  },
});

const deleteTunnel = serverAction({
  id: "tunnels.delete",
  mcpName: "delete_tunnel",
  mcpTitle: "Remove a tunnel's registration",
  description:
    "Forget a registered tunnel (cannot be undone). Only the registration goes: the tunnel keeps running and serving every hostname in its config. Withdraw its routes first (delete_tunnel_route) if that is the intent. Waits for a strong approval; needs tunnel:manage.",
  input: z.object({ id: tunnelRowId }),
  permission: TUNNEL_MANAGE,
  strong: true,
  risk: "destructive",
  params: (input) => ({ id: input.id }),
  run: async (scope, input, ctx) => {
    unwrap(
      await deleteTunnelFor(scope, input.id, writeViaOf(ctx)),
      "tunnelDeleteFailed"
    );
    return {};
  },
});

const createRoute = serverAction({
  id: "tunnels.createRoute",
  mcpName: "create_tunnel_route",
  mcpTitle: "Publish a hostname on a tunnel",
  description:
    "Publish <label>.<zone> to the public internet through a tunnel: Menara edits the tunnel's config.yml on the host over SSH (validated by cloudflared), restarts the stack, waits for it to be healthy (restoring the old file if it is not) and then creates the DNS record. The label is one flat label; originHost is a running container the tunnel shares a Docker network with (see list_tunnel_origin_candidates, attach_tunnel_network) and originPort the port it listens on inside that network. Takes tens of seconds. Waits for a strong approval; needs tunnel:manage.",
  input: tunnelRouteInputSchema.omit({ tunnelId: true }).extend({
    id: tunnelRowId,
    label: tunnelRouteInputSchema.shape.label.describe(
      "One flat DNS label, published as <label>.<zone>"
    ),
    originHost: tunnelRouteInputSchema.shape.originHost.describe(
      "The origin container's name"
    ),
    originPort: tunnelRouteInputSchema.shape.originPort.describe(
      "The port the origin listens on inside its Docker network"
    ),
  }),
  permission: TUNNEL_MANAGE,
  strong: true,
  risk: "write",
  params: (input) => ({
    id: input.id,
    label: input.label,
    originHost: input.originHost,
    originPort: input.originPort,
  }),
  run: async (scope, { id, ...route }, ctx) => ({
    hostname: unwrap(
      await createTunnelRouteFor(
        scope,
        { tunnelId: id, ...route },
        writeViaOf(ctx)
      ),
      "routeCreateFailed"
    )?.hostname,
  }),
});

const deleteRoute = serverAction({
  id: "tunnels.deleteRoute",
  mcpName: "delete_tunnel_route",
  mcpTitle: "Withdraw a hostname from a tunnel",
  description:
    "Withdraw a published hostname (cannot be undone): Menara removes its rule from the tunnel's config.yml over SSH, restarts the stack (restoring the old file if it does not come back healthy) and deletes the DNS record. Waits for a strong approval; needs tunnel:manage.",
  input: z.object({
    id: tunnelRowId,
    hostname: tunnelHostnameSchema.describe(
      "The full hostname, as get_tunnel_routes shows it"
    ),
  }),
  permission: TUNNEL_MANAGE,
  strong: true,
  risk: "destructive",
  params: (input) => ({ id: input.id, hostname: input.hostname }),
  run: async (scope, input, ctx) => {
    unwrap(
      await deleteTunnelRouteFor(
        scope,
        { tunnelId: input.id, hostname: input.hostname },
        writeViaOf(ctx)
      ),
      "routeDeleteFailed"
    );
    return {};
  },
});

const attachNetwork = serverAction({
  id: "tunnels.attachNetwork",
  mcpName: "attach_tunnel_network",
  mcpTitle: "Attach a tunnel to a Docker network",
  description:
    "Attach the tunnel's container to one more Docker network so it can reach an application there: Menara edits the stack's compose file over SSH, applies it and waits for the tunnel to be healthy (restoring the old file if it is not). Already attached is answered as success. Waits for a strong approval; needs tunnel:manage.",
  input: z.object({
    id: tunnelRowId,
    network: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .describe(
        "The Docker network's name, as list_tunnel_origin_candidates shows it"
      ),
  }),
  permission: TUNNEL_MANAGE,
  strong: true,
  risk: "write",
  idempotent: true,
  params: (input) => ({ id: input.id, network: input.network }),
  run: async (scope, input, ctx) => {
    unwrap(
      await attachTunnelNetworkFor(
        scope,
        { tunnelId: input.id, network: input.network },
        writeViaOf(ctx)
      ),
      "networkAttachFailed"
    );
    return {};
  },
});

// --- zones (tunnel:manage) --------------------------------------------------------------

const zoneFields = {
  name: "plain",
  zoneId: "plain",
  apiToken: "secret",
} as const;

const createZone = serverAction({
  id: "tunnels.createCloudflareZone",
  mcpName: "create_cloudflare_zone",
  mcpTitle: "Add a Cloudflare zone",
  description:
    "Register a Cloudflare zone (a domain hostnames are published under): its apex domain name, Cloudflare's zone id (32 hexadecimal characters) and optionally its own API token (write-only); without one the zone uses the Cloudflare account's token. Waits for a strong approval; needs tunnel:manage.",
  input: cloudflareZoneInputSchema.extend({
    name: cloudflareZoneInputSchema.shape.name.describe(
      "The apex domain, e.g. example.com"
    ),
    zoneId: cloudflareZoneInputSchema.shape.zoneId.describe(
      "Cloudflare's zone id (32 hexadecimal characters)"
    ),
    apiToken: apiToken.optional(),
  }),
  permission: TUNNEL_MANAGE,
  strong: true,
  risk: "write",
  writeOnlyInputs: ["apiToken"],
  params: (input) => newValues(input, zoneFields),
  run: async (scope, input, ctx) => ({
    id: unwrap(
      await createCloudflareZoneFor(scope, input, writeViaOf(ctx)),
      "zoneCreateFailed"
    )?.id,
  }),
});

const updateZone = serverAction({
  id: "tunnels.updateCloudflareZone",
  mcpName: "update_cloudflare_zone",
  mcpTitle: "Change a Cloudflare zone",
  description:
    "Change a registered zone: only the fields you send change (name, zoneId = Cloudflare's zone id, apiToken = a new write-only token; omit it to keep the stored one). Waits for a strong approval; needs tunnel:manage.",
  input: cloudflareZoneUpdateSchema.extend({
    id: zoneRowId,
    apiToken: apiToken.optional(),
  }),
  permission: TUNNEL_MANAGE,
  strong: true,
  risk: "write",
  idempotent: true,
  writeOnlyInputs: ["apiToken"],
  params: (input) => ({ id: input.id, ...newValues(input, zoneFields) }),
  run: async (scope, { id, ...data }, ctx) => {
    unwrap(
      await updateCloudflareZoneFor(scope, id, data, writeViaOf(ctx)),
      "zoneUpdateFailed"
    );
    return {};
  },
});

const deleteZone = serverAction({
  id: "tunnels.deleteCloudflareZone",
  mcpName: "delete_cloudflare_zone",
  mcpTitle: "Remove a Cloudflare zone",
  description:
    "Remove a registered zone and its stored token (cannot be undone). Refused while a tunnel uses it (zoneInUse). Waits for a strong approval; needs tunnel:manage.",
  input: z.object({ id: zoneRowId }),
  permission: TUNNEL_MANAGE,
  strong: true,
  risk: "destructive",
  params: (input) => ({ id: input.id }),
  run: async (scope, input, ctx) => {
    unwrap(
      await deleteCloudflareZoneFor(scope, input.id, writeViaOf(ctx)),
      "zoneDeleteFailed"
    );
    return {};
  },
});

// --- remote tunnels and the account (server:manage) -------------------------------------

const registerRemoteTunnel = serverAction({
  id: "remoteTunnels.register",
  mcpName: "register_remote_tunnel",
  mcpTitle: "Register a remote tunnel",
  description:
    "Register a remotely-managed Cloudflare tunnel of the account for a server (one per server): the server, the tunnel's Cloudflare id (list_cloudflare_account_tunnels) and the origin host its hostnames point at (default localhost). The name comes from Cloudflare; a locally configured tunnel is refused. Waits for a strong approval; needs server:manage.",
  input: remoteTunnelInputSchema.extend({
    serverId: uuidSchema.describe("The server's id, from list_servers"),
    tunnelId: remoteTunnelInputSchema.shape.tunnelId.describe(
      "The tunnel's Cloudflare id, from list_cloudflare_account_tunnels"
    ),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  params: (input) =>
    newValues(input, {
      serverId: "plain",
      tunnelId: "plain",
      originHost: "plain",
    }),
  run: async (scope, input, ctx) => ({
    remoteTunnel: await registerRemoteTunnelFor(scope, input, writeViaOf(ctx)),
  }),
});

const deleteRemoteTunnel = serverAction({
  id: "remoteTunnels.delete",
  mcpName: "delete_remote_tunnel",
  mcpTitle: "Remove a remote tunnel's registration",
  description:
    "Remove a remote tunnel's registration (cannot be undone; the tunnel in Cloudflare stays). Refused while an environment uses it. Waits for a strong approval; needs server:manage.",
  input: z.object({
    id: uuidSchema.describe(
      "The registered remote tunnel's id, from list_remote_tunnels"
    ),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "destructive",
  params: (input) => ({ id: input.id }),
  run: async (scope, input, ctx) => {
    await deleteRemoteTunnelFor(scope, input.id, writeViaOf(ctx));
    return {};
  },
});

const saveAccount = serverAction({
  id: "cloudflareAccount.save",
  mcpName: "save_cloudflare_account",
  mcpTitle: "Save the Cloudflare account",
  description:
    "Set the Cloudflare account Menara manages tunnels, Access apps and DNS in (overwrites the instance's Cloudflare credential): the account id (32 hexadecimal characters), an API token (write-only; omit it to keep the stored one, required the first time and when the account id changes) and optionally the Access identity provider's id (null clears it). Waits for a strong approval; needs server:manage.",
  input: cloudflareAccountInputSchema.extend({
    accountId: cloudflareAccountInputSchema.shape.accountId.describe(
      "Cloudflare's account id (32 hexadecimal characters)"
    ),
    apiToken: apiToken.optional(),
    accessIdpId: cloudflareAccountInputSchema.shape.accessIdpId.describe(
      "The Access identity provider Menara's Access apps allow; null clears it"
    ),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  idempotent: true,
  writeOnlyInputs: ["apiToken"],
  params: (input) =>
    newValues(input, {
      accountId: "plain",
      apiToken: "secret",
      accessIdpId: "plain",
    }),
  run: async (scope, input, ctx) => ({
    account: await saveCloudflareAccountFor(scope, input, writeViaOf(ctx)),
  }),
});

export const TUNNEL_ACTIONS: readonly AnyActionDefinition[] = [
  listTunnels,
  getTunnel,
  tunnelRoutes,
  originCandidates,
  cloudflareZones,
  s3ConnectionLocation,
  remoteTunnelsList,
  getAccount,
  verifyAccount,
  accountTunnels,
  accessPolicies,
  identityProviders,
  testZone,
  createTunnel,
  updateTunnel,
  createRoute,
  attachNetwork,
  createZone,
  updateZone,
  registerRemoteTunnel,
  saveAccount,
  deleteTunnel,
  deleteRoute,
  deleteZone,
  deleteRemoteTunnel,
];
