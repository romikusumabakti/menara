import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import { serverView } from "@/lib/server-view";
import { serverInputSchema, uuidSchema } from "@/lib/validation";
import {
  createConnectionFor,
  createConnectionSchema,
  deleteConnectionFor,
  listConnectionsFor,
  previewConnectionFor,
  previewConnectionSchema,
  syncNowFor,
  testConnectionFor,
  trustCertificateFor,
  trustCertificateSchema,
  updateConnectionFor,
  updateConnectionSchema,
} from "@/server/services/proxmox-connections";
import {
  adoptDefaultsFor,
  adoptGuestFor,
  hideGuestFor,
  linkServerFor,
  linkSuggestionsFor,
  listDiscoveredFor,
  unhideGuestFor,
  unlinkServerFor,
  updateServerAddressFromGuestFor,
} from "@/server/services/proxmox-discovery";
import { SERVER_MANAGE, serverAction, unwrap } from "./servers";
import { definedParams, newValues, writeViaOf } from "./shared";

// Proxmox connections and discovered guests as actions (batch 12b), on the
// scope-taking cores the proxmox routes call. Everything here is the strong
// org right server:manage (admin, infra): the reads (connections, the
// certificate preview, a connection test, discovered guests, link suggestions,
// adopt defaults) run under a strong-read grant, every change waits for its
// own strong approval, and deleting a connection cannot be undone. The Proxmox
// API is read-only (a PVEAuditor token); the token secret is write-only: an
// approval shows it as changed and no output carries it (the connection rows
// are the safe ones, `hasToken` only). Syncing shares its lock with the
// one-minute job and answers `running: true` while one runs.

/** The refusals of the Proxmox cores, by code (each is an `actionErrors` key). */
export const REFUSALS: Record<string, ContentfulStatusCode> = {
  proxmoxGuestNotFound: 404,
  proxmoxServerNotFound: 404,
  proxmoxGuestAlreadyLinked: 409,
  proxmoxGuestMissing: 409,
  proxmoxNotLinked: 409,
  proxmoxAddressNotIp: 409,
  proxmoxNoConfigAddress: 409,
  proxmoxCertificateChanged: 409,
  proxmoxConnectionNameTaken: 409,
  proxmoxUnauthorized: 502,
  proxmoxForbidden: 502,
  proxmoxUnreachable: 502,
  proxmoxBadResponse: 502,
  proxmoxInvalidUrl: 400,
  proxmoxInvalidToken: 400,
  proxmoxInvalidFingerprint: 400,
};

const connectionId = uuidSchema.describe(
  "The Proxmox connection's id, from list_proxmox_connections"
);
const guestId = uuidSchema.describe(
  "The guest's id, from list_discovered_proxmox_guests"
);
const serverId = uuidSchema.describe("The server's id, from list_servers");
const fingerprint = z
  .string()
  .max(200)
  .describe(
    "The certificate's SHA-256 fingerprint (64 hex digits, colons optional), as preview_proxmox_connection shows it"
  );

const SERVER_FIELDS = {
  name: "plain",
  host: "plain",
  username: "plain",
  password: "secret",
  sftpRoot: "plain",
  placement: "plain",
  infraOnly: "plain",
} as const;

// --- reads -----------------------------------------------------------------------

const listConnections = serverAction({
  id: "proxmox.listConnections",
  mcpName: "list_proxmox_connections",
  mcpTitle: "List the Proxmox connections",
  description:
    "List the Proxmox connections (nodes or clusters guests are read from): id, name, API URL, token id, whether a token is stored (never its secret), the pinned certificate fingerprint, the last sync and its error, and the count of guests Proxmox still reports. Reads under your strong-read grant; needs server:manage.",
  input: z.object({}),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, _input, ctx) => ({
    connections: await listConnectionsFor(scope, writeViaOf(ctx)),
  }),
});

const previewConnection = serverAction({
  id: "proxmox.previewConnection",
  mcpName: "preview_proxmox_connection",
  mcpTitle: "Read a Proxmox node's certificate fingerprint",
  description:
    "Open a TLS connection to a Proxmox API URL (https://HOST:8006) and answer the SHA-256 fingerprint of the certificate it presents, for you to confirm with the node's owner before create_proxmox_connection pins it. Reads under your strong-read grant; needs server:manage.",
  input: previewConnectionSchema.extend({
    apiUrl: previewConnectionSchema.shape.apiUrl.describe(
      "The Proxmox API URL, https://HOST:8006"
    ),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, input, ctx) =>
    previewConnectionFor(scope, input, writeViaOf(ctx)),
});

const testConnection = serverAction({
  id: "proxmox.testConnection",
  mcpName: "test_proxmox_connection",
  mcpTitle: "Test a Proxmox connection",
  description:
    "Call the Proxmox API with a connection's stored token and answer the nodes it sees, the count of guests, and the PVEAuditor privileges the token lacks. Reads under your strong-read grant; needs server:manage.",
  input: z.object({ connectionId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, input, ctx) =>
    testConnectionFor(scope, input.connectionId, writeViaOf(ctx)),
});

const discovered = serverAction({
  id: "proxmox.discovered",
  mcpName: "list_discovered_proxmox_guests",
  mcpTitle: "List the discovered Proxmox guests",
  description:
    "List the guests Proxmox still reports that no server is linked to (templates left out): id, connection, node, vmid, type, name, status, tags, addresses, resources and last seen. Hidden guests only with includeHidden. Reads under your strong-read grant; needs server:manage.",
  input: z.object({
    connectionId: connectionId
      .optional()
      .describe("Only this connection's guests"),
    includeHidden: z
      .boolean()
      .optional()
      .describe("Also the guests hidden from the list (default false)"),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, input, ctx) => ({
    guests: await listDiscoveredFor(scope, input, writeViaOf(ctx)),
  }),
});

const suggestions = serverAction({
  id: "proxmox.suggestions",
  mcpName: "suggest_proxmox_links",
  mcpTitle: "Suggest links between servers and Proxmox guests",
  description:
    "Suggested links between servers and guests over the current inventory: guessed and ambiguous matches for unlinked servers, and a re-link for a server whose guest went missing. All servers, or one with serverId. Reads under your strong-read grant; needs server:manage.",
  input: z.object({
    serverId: serverId.optional().describe("Only this server's suggestions"),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, input, ctx) => ({
    suggestions: await linkSuggestionsFor(
      scope,
      input.serverId,
      writeViaOf(ctx)
    ),
  }),
});

const adoptDefaults = serverAction({
  id: "proxmox.adoptDefaults",
  mcpName: "get_proxmox_adopt_defaults",
  mcpTitle: "Get the defaults for adopting a Proxmox guest",
  description:
    "What adopting a guest as a server starts with: its name, the host Menara would use (an address of the guest and where it came from), and the user of the server adopted last from the same connection. Reads under your strong-read grant; needs server:manage.",
  input: z.object({ guestId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, input, ctx) =>
    adoptDefaultsFor(scope, input.guestId, writeViaOf(ctx)),
});

// --- connections ---------------------------------------------------------------------

const createConnection = serverAction({
  id: "proxmox.createConnection",
  mcpName: "create_proxmox_connection",
  mcpTitle: "Add a Proxmox connection",
  description:
    "Add a Proxmox node or cluster: a name, the API URL (https://HOST:8006), an API token (tokenId user@realm!name and its secret, write-only) and the certificate fingerprint you confirmed with preview_proxmox_connection. Menara checks the certificate is the one presented and that the token can list guests before saving. Waits for a strong approval; needs server:manage.",
  input: createConnectionSchema.extend({
    name: createConnectionSchema.shape.name.describe("The connection's name"),
    apiUrl: createConnectionSchema.shape.apiUrl.describe(
      "The Proxmox API URL, https://HOST:8006"
    ),
    tokenId: createConnectionSchema.shape.tokenId.describe(
      "The API token's id, user@realm!name"
    ),
    tokenSecret: createConnectionSchema.shape.tokenSecret.describe(
      "The API token's secret (write-only: never shown or stored in logs)"
    ),
    fingerprint,
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  writeOnlyInputs: ["tokenSecret"],
  params: (input) =>
    newValues(input, {
      name: "plain",
      apiUrl: "plain",
      tokenId: "plain",
      tokenSecret: "secret",
      fingerprint: "plain",
    }),
  run: async (scope, input, ctx) => ({
    connection: await createConnectionFor(scope, input, writeViaOf(ctx)),
  }),
});

const updateConnection = serverAction({
  id: "proxmox.updateConnection",
  mcpName: "update_proxmox_connection",
  mcpTitle: "Change a Proxmox connection",
  description:
    "Change a Proxmox connection's name, token id or token secret (write-only). Only the fields you send change; a new token id needs its secret, and a new token is tested before it is stored. Waits for a strong approval; needs server:manage.",
  input: updateConnectionSchema.extend({
    connectionId,
    tokenSecret: updateConnectionSchema.shape.tokenSecret.describe(
      "The API token's new secret (write-only: never shown or stored in logs)"
    ),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  idempotent: true,
  writeOnlyInputs: ["tokenSecret"],
  params: (input) => ({
    connectionId: input.connectionId,
    ...newValues(input, {
      name: "plain",
      tokenId: "plain",
      tokenSecret: "secret",
    }),
  }),
  run: async (scope, { connectionId: id, ...data }, ctx) => ({
    connection: await updateConnectionFor(scope, id, data, writeViaOf(ctx)),
  }),
});

const trustCertificate = serverAction({
  id: "proxmox.trustCertificate",
  mcpName: "trust_proxmox_certificate",
  mcpTitle: "Trust a Proxmox node's new certificate",
  description:
    "After a node's certificate changed (a sync stops with proxmoxCertificateChanged), pin the certificate it presents now, only if its fingerprint is the one given. Compare it with the node's owner first. Waits for a strong approval; needs server:manage.",
  input: trustCertificateSchema.extend({ connectionId, fingerprint }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  params: (input) => ({
    connectionId: input.connectionId,
    fingerprint: input.fingerprint,
  }),
  run: async (scope, { connectionId: id, ...data }, ctx) => ({
    connection: await trustCertificateFor(scope, id, data, writeViaOf(ctx)),
  }),
});

const deleteConnection = serverAction({
  id: "proxmox.deleteConnection",
  mcpName: "delete_proxmox_connection",
  mcpTitle: "Delete a Proxmox connection",
  description:
    "Delete a Proxmox connection and the guests it discovered (cannot be undone); servers linked to those guests stay and lose the link. Waits for a strong approval; needs server:manage.",
  input: z.object({ connectionId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "destructive",
  params: (input) => ({ connectionId: input.connectionId }),
  run: async (scope, input, ctx) =>
    deleteConnectionFor(scope, input.connectionId, writeViaOf(ctx)),
});

const sync = serverAction({
  id: "proxmox.sync",
  mcpName: "sync_proxmox",
  mcpTitle: "Sync the Proxmox connections now",
  description:
    "Read the guests of every Proxmox connection now (it shares its lock with the one-minute sync: while one runs the answer is running true at once). Answers each connection's guest count or its error code. Waits for a strong approval; needs server:manage.",
  input: z.object({}),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  idempotent: true,
  run: async (scope, _input, ctx) => syncNowFor(scope, writeViaOf(ctx)),
});

// --- guests and links --------------------------------------------------------------------

const adoptGuest = serverAction({
  id: "proxmox.adoptGuest",
  mcpName: "adopt_proxmox_guest",
  mcpTitle: "Adopt a Proxmox guest as a server",
  description:
    "Create a server from a discovered guest and link it to the guest in one step: the same fields as create_server (a name, host, user, and a password stored encrypted or auth 'key' with sshFrom) plus the guestId. Start from get_proxmox_adopt_defaults. Refused when the guest is already linked or Proxmox no longer reports it. Waits for a strong approval; needs server:manage.",
  input: serverInputSchema.extend({
    guestId,
    password: z
      .string()
      .min(1)
      .max(1024)
      .optional()
      .describe("The SSH password (write-only: never shown or stored in logs)"),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  writeOnlyInputs: ["password"],
  params: (input) => ({
    guestId: input.guestId,
    ...newValues(input, {
      ...SERVER_FIELDS,
      auth: "plain",
      sshFrom: "plain",
    }),
  }),
  run: async (scope, { guestId: id, ...data }, ctx) => {
    const created = unwrap(
      await adoptGuestFor(scope, id, data, writeViaOf(ctx)),
      "serverCreateFailed"
    );
    return { server: created ? serverView(created) : null };
  },
});

const hideGuest = serverAction({
  id: "proxmox.hideGuest",
  mcpName: "hide_proxmox_guest",
  mcpTitle: "Hide a discovered Proxmox guest",
  description:
    "Hide a guest from the discovered list for everyone (unhide_proxmox_guest brings it back). Waits for a strong approval; needs server:manage.",
  input: z.object({ guestId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  idempotent: true,
  params: (input) => ({ guestId: input.guestId }),
  run: async (scope, input, ctx) =>
    hideGuestFor(scope, input.guestId, writeViaOf(ctx)),
});

const unhideGuest = serverAction({
  id: "proxmox.unhideGuest",
  mcpName: "unhide_proxmox_guest",
  mcpTitle: "Show a hidden Proxmox guest again",
  description:
    "Bring a hidden guest back to the discovered list. Waits for a strong approval; needs server:manage.",
  input: z.object({ guestId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  idempotent: true,
  params: (input) => ({ guestId: input.guestId }),
  run: async (scope, input, ctx) =>
    unhideGuestFor(scope, input.guestId, writeViaOf(ctx)),
});

const linkServer = serverAction({
  id: "proxmox.linkServer",
  mcpName: "link_server_to_proxmox_guest",
  mcpTitle: "Link a server to a Proxmox guest",
  description:
    "Link a server to a guest by hand; a server linked to another guest is re-linked (a VM that moved node or VMID). Refused when another server is linked to the guest or Proxmox no longer reports it. Waits for a strong approval; needs server:manage.",
  input: z.object({ serverId, guestId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  idempotent: true,
  params: (input) => ({ serverId: input.serverId, guestId: input.guestId }),
  run: async (scope, input, ctx) =>
    linkServerFor(scope, input.serverId, input.guestId, writeViaOf(ctx)),
});

const unlinkServer = serverAction({
  id: "proxmox.unlinkServer",
  mcpName: "unlink_server_from_proxmox_guest",
  mcpTitle: "Unlink a server from its Proxmox guest",
  description:
    "Drop a server's link to its guest; Proxmox and the guest are untouched. Refused when the server is not linked. Waits for a strong approval; needs server:manage.",
  input: z.object({ serverId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  params: (input) => ({ serverId: input.serverId }),
  run: async (scope, input, ctx) =>
    unlinkServerFor(scope, input.serverId, writeViaOf(ctx)),
});

const updateServerAddress = serverAction({
  id: "proxmox.updateServerAddress",
  mcpName: "update_server_address_from_proxmox",
  mcpTitle: "Take a server's address from its Proxmox guest",
  description:
    "Set a linked server's IP host to the one static address its guest's config has (never replacing a DNS name; the pinned host key is forgotten, as for update_server). A password server is refused (serverPasswordRequiredForHostChange): its stored password never follows it to a new address, so change its host with update_server and the password. Waits for a strong approval; needs server:manage.",
  input: z.object({ serverId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  idempotent: true,
  params: (input) => definedParams({ serverId: input.serverId }),
  run: async (scope, input, ctx) => {
    unwrap(
      await updateServerAddressFromGuestFor(
        scope,
        input.serverId,
        writeViaOf(ctx)
      ),
      "serverUpdateFailed"
    );
    return {};
  },
});

export const PROXMOX_ACTIONS: readonly AnyActionDefinition[] = [
  listConnections,
  previewConnection,
  testConnection,
  discovered,
  suggestions,
  adoptDefaults,
  createConnection,
  updateConnection,
  trustCertificate,
  deleteConnection,
  sync,
  adoptGuest,
  hideGuest,
  unhideGuest,
  linkServer,
  unlinkServer,
  updateServerAddress,
];
