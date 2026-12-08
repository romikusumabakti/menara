import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  type AccessScope,
  type ProjectTarget,
  roleOn,
} from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionContext,
  ActionPermission,
  ActionRisk,
  AgentOutputFilter,
  PerInputPermission,
} from "@/lib/actions/types";
import type { DatabaseHost } from "@/lib/db/schema";
import { serverView } from "@/lib/server-view";
import type { ActionResponse } from "@/lib/types";
import {
  databaseHostInputSchema,
  databaseHostNetworkSchema,
  serverInputSchema,
  serverUpdateSchema,
  uuidSchema,
} from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import {
  createDatabaseHostFor,
  deleteDatabaseHostFor,
  listDatabaseHostsFor,
  updateDatabaseHostNetworkFor,
} from "@/server/services/database-hosts";
import {
  getServerPreflightFor,
  runServerPreflightFor,
  suggestEntryPortFor,
} from "@/server/services/preflight";
import { checkServerDiskFor } from "@/server/services/server-disk";
import { projectIdsUsingServer } from "@/server/services/server-disk-repository";
import {
  checkKeyLoginFor,
  moveToKeyFor,
  reinstallKeyFor,
  serverAuthorizedLineFor,
  trustHostKeyFor,
} from "@/server/services/server-keys";
import {
  bulkDeleteServersFor,
  createServerFor,
  deleteServerFor,
  getServerUsageFor,
  testServerConnectionFor,
  updateServerFor,
} from "@/server/services/servers";
import { definedParams, newValues, writeViaOf } from "./shared";

// Servers and database hosts as actions (batch 12b), on the scope-taking
// cores the servers and database-hosts routes call, so an agent meets the
// UI's rules. Managing servers is the strong org right server:manage (admin,
// infra): its reads (the stored scan, the free entry port, a key server's
// authorized_keys line) run under a strong-read grant, and every change,
// probe or SSH job waits for its own strong approval (a connection test may
// pin a saved server's host key). Deleting a server or a database host cannot
// be undone. Reading where a server is used is the weak server:read; the
// database host list is for everyone who works with projects (an engineer
// binds a shared database without server:manage). Checking a server's disk
// takes either path the UI has: a project role on a project with an
// environment on the server (no approval), or, with `asServerManager`,
// server:manage and a strong approval (also a server no project uses).
// Passwords are write-only: an approval shows them as changed, and no output
// carries one.

const SERVER_READ: ActionPermission = { org: { server: ["read"] } };
export const SERVER_MANAGE: ActionPermission = { org: { server: ["manage"] } };
const PROJECT_READ: ActionPermission = { project: { project: ["read"] } };

/** The refusals of the cores, by code (each is an `actionErrors` key). */
export const REFUSALS: Record<string, ContentfulStatusCode> = {
  invalidInput: 422,
  invalidFrom: 400,
  serverNotFound: 404,
  serverCreateFailed: 502,
  serverUpdateFailed: 502,
  serverDeleteFailed: 502,
  serverInUse: 409,
  keyServerNoPassword: 409,
  serverPasswordRequiredForHostChange: 400,
  // The key actions (server-keys#refuse).
  notKeyServer: 409,
  keyJobRunning: 409,
  noPassword: 409,
  unreachable: 502,
  passwordRejected: 409,
  hostKeyMismatch: 409,
  hostKeyChanged: 409,
  sudoNeedsPassword: 409,
  sshDirUnsafe: 409,
  keyInstallFailed: 409,
  keyLoginFailed: 409,
  keyLineNotFound: 409,
  keyTypeUnsupported: 409,
  oldKeyNotRemoved: 409,
  preflightFailed: 502,
  databaseHostNotFound: 404,
  databaseHostUnreachable: 502,
  databaseHostVersion: 400,
  databaseHostExists: 409,
  databaseHostInUse: 409,
};

/**
 * A server core's answer: its data, or its refusal as a coded one (`failed`
 * when the answer names no code the catalog knows).
 */
export function unwrap<T>(
  response: ActionResponse<T>,
  failed: string
): T | undefined {
  if (response.success) return (response as { data?: T }).data;
  const code =
    response.code !== undefined && response.code in REFUSALS
      ? response.code
      : failed;
  throw new CodedHTTPException(REFUSALS[code] ?? 502, code, response.message);
}

const hostView = (host: DatabaseHost) => ({
  id: host.id,
  serverId: host.serverId,
  label: host.label,
  containerName: host.containerName,
  network: host.network,
});

const serverId = uuidSchema.describe("The server's id, from list_servers");
const password = z
  .string()
  .min(1)
  .max(1024)
  .describe("The SSH password (write-only: never shown or stored in logs)");

export type ServerSpec<I extends z.ZodType, O> = {
  id: `${string}.${string}`;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  permission: ActionPermission | PerInputPermission<z.infer<I>>;
  /** The UI asks a strong sign-in (for this input). */
  strong: boolean | ((input: z.infer<I>) => boolean);
  risk: ActionRisk;
  idempotent?: boolean;
  writeOnlyInputs?: readonly string[];
  outputFilter?: AgentOutputFilter;
  /** The project the input targets (a project permission); absent = none. */
  projectOf?: (
    input: z.infer<I>,
    scope: AccessScope
  ) => Promise<ProjectTarget | null>;
  /** Display params for the approval page. */
  params?: (input: z.infer<I>) => Record<string, string | number | undefined>;
  run(scope: AccessScope, input: z.infer<I>, ctx: ActionContext): Promise<O>;
};

export function serverAction<I extends z.ZodType, O>(
  spec: ServerSpec<I, O>
): AnyActionDefinition {
  return defineAction({
    id: spec.id,
    area: "servers",
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: spec.input,
    permission: spec.permission,
    strong: spec.strong,
    environment: "none",
    risk: spec.risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    ...(spec.idempotent && { idempotent: true }),
    ...(spec.writeOnlyInputs && { writeOnlyInputs: spec.writeOnlyInputs }),
    ...(spec.outputFilter && { outputFilter: spec.outputFilter }),
    ...(spec.projectOf && { projectOf: spec.projectOf }),
    summary: (input: z.infer<I>) => ({
      titleKey: `actions.${spec.id}`,
      params: definedParams(spec.params?.(input) ?? {}),
    }),
    run: spec.run,
  });
}

const ofServer = (input: { serverId: string }) => ({
  serverId: input.serverId,
});

// --- reads -----------------------------------------------------------------------

const usage = serverAction({
  id: "servers.usage",
  mcpName: "get_server_usage",
  mcpTitle: "Get the environments that use a server",
  description:
    "List the environments whose services run on a server: per environment its id, name, slug, project key and name, and the roles it runs there (db, backend, frontend).",
  input: z.object({ serverId }),
  permission: SERVER_READ,
  strong: false,
  risk: "read",
  run: async (scope, input) => ({
    environments: await getServerUsageFor(scope, input.serverId),
  }),
});

const authorizedLine = serverAction({
  id: "servers.authorizedLine",
  mcpName: "get_server_authorized_line",
  mcpTitle: "Get a key server's authorized_keys line",
  description:
    "For a server that signs in with Menara's SSH key: the authorized_keys line of that key restricted to the from= address given, and the shell command that installs it (a public key, no secret). Reads under your strong-read grant; needs server:manage.",
  input: z.object({
    serverId,
    from: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .describe(
        "The address or subnet Menara connects from, as the line's from= (e.g. 10.0.0.5 or 10.0.0.0/24)"
      ),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, input, ctx) =>
    serverAuthorizedLineFor(scope, input.serverId, input.from, writeViaOf(ctx)),
});

const freePort = serverAction({
  id: "servers.freePort",
  mcpName: "suggest_server_entry_port",
  mcpTitle: "Suggest a free entry port on a server",
  description:
    "The lowest entry port free on a server (not listening, not published and not chosen by another environment there), from its stored preflight scan; null while the server has no scan (run_server_preflight first). Reads under your strong-read grant; needs server:manage.",
  input: z.object({ serverId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, input, ctx) =>
    suggestEntryPortFor(scope, input.serverId, writeViaOf(ctx)),
});

const preflight = serverAction({
  id: "servers.preflight",
  mcpName: "get_server_preflight",
  mcpTitle: "Get a server's stored preflight scan",
  description:
    "The facts the last preflight scan stored for a server (listening and published ports, Docker and Compose versions, registry access) and when it ran; null when it was never scanned. Reads under your strong-read grant; needs server:manage.",
  input: z.object({ serverId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, input, ctx) =>
    getServerPreflightFor(scope, input.serverId, writeViaOf(ctx)),
});

// --- probes and SSH jobs -------------------------------------------------------------

const runPreflight = serverAction({
  id: "servers.runPreflight",
  mcpName: "run_server_preflight",
  mcpTitle: "Scan a server",
  description:
    "Scan a server over SSH (ports in use, Docker, Compose, registry access) and store the result. Waits for a strong approval; needs server:manage.",
  input: z.object({ serverId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  params: ofServer,
  run: async (scope, input, ctx) => ({
    preflight: await runServerPreflightFor(
      scope,
      input.serverId,
      writeViaOf(ctx)
    ),
  }),
});

const checkDisk = serverAction({
  id: "servers.checkDisk",
  mcpName: "check_server_disk",
  mcpTitle: "Measure a server's disks now",
  description:
    "Measure a server's disks over SSH and store the result (a measurement under a minute old is answered as is). Open to anyone with a role on a project that has an environment on the server; for a server no project of yours uses, set asServerManager (needs server:manage and waits for a strong approval).",
  input: z.object({
    serverId,
    asServerManager: z
      .boolean()
      .optional()
      .describe(
        "Check as a server manager (server:manage, waits for a strong approval) instead of through a project that uses the server"
      ),
  }),
  // The UI's two paths: the strong org right, or any role on a project
  // using the server (refused before any approval when neither holds).
  permission: {
    variants: [SERVER_MANAGE, PROJECT_READ],
    of: (input: { asServerManager?: boolean }) =>
      input.asServerManager ? SERVER_MANAGE : PROJECT_READ,
  },
  strong: (input) => input.asServerManager === true,
  risk: "write",
  projectOf: async (input, scope) => {
    if (input.asServerManager) return null;
    const projectId = (await projectIdsUsingServer(input.serverId)).find(
      (id) => roleOn(scope, id) !== null
    );
    return projectId ? { projectId } : null;
  },
  params: (input) => ({
    serverId: input.serverId,
    ...(input.asServerManager && { asServerManager: "true" }),
  }),
  run: async (scope, input, ctx) => ({
    disk: await checkServerDiskFor(scope, input.serverId, writeViaOf(ctx)),
  }),
});

const checkKeyLogin = serverAction({
  id: "servers.checkKeyLogin",
  mcpName: "check_server_key_login",
  mcpTitle: "Check a key server's login",
  description:
    "Sign in to a key server with Menara's key alone and read Menara's line from its authorized_keys: success clears the server's key error and records the from= address the line carries. Waits for a strong approval; needs server:manage.",
  input: z.object({ serverId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  params: ofServer,
  run: async (scope, input, ctx) => {
    await checkKeyLoginFor(scope, input.serverId, writeViaOf(ctx));
    return {};
  },
});

const moveToKey = serverAction({
  id: "servers.moveToKey",
  mcpName: "move_server_to_key",
  mcpTitle: "Move a server to the SSH key",
  description:
    "Install Menara's SSH key on a password server with its stored password, prove a key login and then forget the password (a failed step puts the authorized_keys file back and keeps the password). Waits for a strong approval; needs server:manage.",
  input: z.object({ serverId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  params: ofServer,
  run: async (scope, input, ctx) => {
    await moveToKeyFor(scope, input.serverId, writeViaOf(ctx));
    return {};
  },
});

const reinstallKey = serverAction({
  id: "servers.reinstallKey",
  mcpName: "reinstall_server_key",
  mcpTitle: "Reinstall the SSH key on a server",
  description:
    "Write Menara's key line on a server again, signing in once with a password you give (used once, never stored), then prove a key login. Waits for a strong approval; needs server:manage.",
  input: z.object({ serverId, password }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  writeOnlyInputs: ["password"],
  params: (input) => ({
    serverId: input.serverId,
    ...newValues(input, { password: "secret" }),
  }),
  run: async (scope, input, ctx) => {
    await reinstallKeyFor(
      scope,
      input.serverId,
      input.password,
      writeViaOf(ctx)
    );
    return {};
  },
});

const trustHostKey = serverAction({
  id: "servers.trustHostKey",
  mcpName: "trust_server_host_key",
  mcpTitle: "Trust a server's new host key",
  description:
    "After a host key mismatch, pin the key the server now offers, only if its fingerprint is still the one given (get_server shows the offered fingerprint). Check it with the server's owner first. Waits for a strong approval; needs server:manage.",
  input: z.object({
    serverId,
    expectedFingerprint: z
      .string()
      .min(1)
      .max(100)
      .describe("The offered host key's fingerprint (SHA256:…) you checked"),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  params: (input) => ({
    serverId: input.serverId,
    expectedFingerprint: input.expectedFingerprint,
  }),
  run: async (scope, input, ctx) => {
    await trustHostKeyFor(
      scope,
      input.serverId,
      input.expectedFingerprint,
      writeViaOf(ctx)
    );
    return {};
  },
});

const testConnection = serverAction({
  id: "servers.testConnection",
  mcpName: "test_server_connection",
  mcpTitle: "Test an SSH connection",
  description:
    "Try an SSH login and answer whether it works (ok, or a message and code). With a password, a password login; without one, a saved server (serverId) signs in as it does (its stored password only on its own host, or the key), and auth 'key' tests an unsaved key server. Pins a saved server's first host key. Waits for a strong approval; needs server:manage.",
  input: z.object({
    host: z.string().trim().min(1).max(255).describe("The host name or IP"),
    username: z.string().trim().min(1).max(255).describe("The SSH user"),
    password: password.optional(),
    serverId: serverId.optional().describe("A saved server to test"),
    auth: z
      .literal("key")
      .optional()
      .describe("Test Menara's key on an unsaved server"),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  writeOnlyInputs: ["password"],
  // An SSH error's text, as the UI shows it.
  outputFilter: { secretLines: ["message"] },
  params: (input) => ({
    ...newValues(input, {
      host: "plain",
      username: "plain",
      password: "secret",
      serverId: "plain",
      auth: "plain",
    }),
  }),
  run: async (scope, input, ctx) =>
    testServerConnectionFor(scope, input, writeViaOf(ctx)),
});

// --- servers -------------------------------------------------------------------------

const serverFields = {
  name: "plain",
  host: "plain",
  username: "plain",
  password: "secret",
  sftpRoot: "plain",
  placement: "plain",
  infraOnly: "plain",
} as const;

const createServer = serverAction({
  id: "servers.create",
  mcpName: "create_server",
  mcpTitle: "Add a server",
  description:
    "Add a server Menara deploys to over SSH: a name, host, user, and either a password (stored encrypted; auth 'password', the default) or auth 'key' with sshFrom, the from= address of Menara's key line installed by hand (verify it with check_server_key_login). sftpRoot confines the file explorer (default /), placement 'open' lets engineers place environments on it (default restricted), infraOnly keeps its terminal and files with admins and infra. Waits for a strong approval; needs server:manage.",
  input: serverInputSchema.extend({
    password: password.optional(),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  writeOnlyInputs: ["password"],
  params: (input) =>
    newValues(input, { ...serverFields, auth: "plain", sshFrom: "plain" }),
  run: async (scope, input, ctx) => {
    const created = unwrap(
      await createServerFor(scope, input, writeViaOf(ctx)),
      "serverCreateFailed"
    );
    return { server: created ? serverView(created) : null };
  },
});

const updateServer = serverAction({
  id: "servers.update",
  mcpName: "update_server",
  mcpTitle: "Change a server",
  description:
    "Change a server's name, host, user, password (password servers only), sftpRoot, placement or infraOnly. Only the fields you send change; a new host forgets the pinned host key, and on a password server needs the password again (serverPasswordRequiredForHostChange). Waits for a strong approval; needs server:manage.",
  input: serverUpdateSchema.extend({
    serverId,
    password: password.optional(),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  idempotent: true,
  writeOnlyInputs: ["password"],
  params: (input) => ({
    serverId: input.serverId,
    ...newValues(input, serverFields),
  }),
  run: async (scope, { serverId: id, ...data }, ctx) => {
    unwrap(
      await updateServerFor(scope, id, data, writeViaOf(ctx)),
      "serverUpdateFailed"
    );
    return {};
  },
});

const deleteServer = serverAction({
  id: "servers.delete",
  mcpName: "delete_server",
  mcpTitle: "Delete a server",
  description:
    "Delete a server and its stored credentials (cannot be undone). Refused while an environment or project uses it (serverInUse). Waits for a strong approval; needs server:manage.",
  input: z.object({ serverId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "destructive",
  params: ofServer,
  run: async (scope, input, ctx) => {
    unwrap(
      await deleteServerFor(scope, input.serverId, writeViaOf(ctx)),
      "serverDeleteFailed"
    );
    return {};
  },
});

const bulkDeleteServers = serverAction({
  id: "servers.bulkDelete",
  mcpName: "bulk_delete_servers",
  mcpTitle: "Delete several servers",
  description:
    "Delete up to 500 servers at once (cannot be undone). One in use or unknown does not stop the others: the answer counts the deleted ones and lists each failure's id and code. Waits for a strong approval; needs server:manage.",
  input: z.object({
    serverIds: z
      .array(uuidSchema)
      .min(1)
      .max(500)
      .describe("Up to 500 server ids, from list_servers"),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "destructive",
  params: (input) => ({ count: input.serverIds.length }),
  run: async (scope, input, ctx) => {
    const result = await bulkDeleteServersFor(
      scope,
      input.serverIds,
      writeViaOf(ctx)
    );
    if (!result.success) return unwrap(result, "serverDeleteFailed");
    return {
      deleted: result.deleted,
      failed: result.failed.map(({ id, code }) => ({ id, code })),
    };
  },
});

// --- database hosts ------------------------------------------------------------------

const databaseHostId = uuidSchema.describe(
  "The database host's id, from list_database_hosts"
);

const listDatabaseHosts = serverAction({
  id: "databaseHosts.list",
  mcpName: "list_database_hosts",
  mcpTitle: "List the database hosts",
  description:
    "List the registered database hosts (shared Postgres containers environments can bind a database on), by label: id, server id, label, container name and Docker network. Optionally on one server. For everyone who works with projects.",
  input: z.object({
    serverId: serverId.optional().describe("Only the hosts on this server"),
  }),
  permission: PROJECT_READ,
  strong: false,
  risk: "read",
  // The list names no project: whoever works with projects reads it.
  projectOf: async () => null,
  run: async (scope, input) => ({
    hosts: await listDatabaseHostsFor(scope, input.serverId),
  }),
});

const createDatabaseHost = serverAction({
  id: "databaseHosts.create",
  mcpName: "create_database_host",
  mcpTitle: "Register a database host",
  description:
    "Register a Postgres container on a server as a database host, after checking over SSH that its superuser can run a query and that it runs Postgres 15 or newer. backupPath is where backups are written inside the container; network defaults to the container's first user-defined Docker network. Waits for a strong approval; needs server:manage.",
  input: databaseHostInputSchema.extend({
    serverId,
    containerName: databaseHostInputSchema.shape.containerName.describe(
      "The Postgres container's name"
    ),
    backupPath: databaseHostInputSchema.shape.backupPath.describe(
      "The absolute path inside the container backups are written to"
    ),
    label: databaseHostInputSchema.shape.label.describe(
      "The name environments pick it by"
    ),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  params: (input) =>
    newValues(input, {
      serverId: "plain",
      containerName: "plain",
      backupPath: "plain",
      label: "plain",
      network: "plain",
    }),
  run: async (scope, input, ctx) => ({
    host: hostView(await createDatabaseHostFor(scope, input, writeViaOf(ctx))),
  }),
});

const updateDatabaseHostNetwork = serverAction({
  id: "databaseHosts.updateNetwork",
  mcpName: "set_database_host_network",
  mcpTitle: "Set a database host's Docker network",
  description:
    "Set or clear (null) the Docker network other containers reach a database host on. Waits for a strong approval; needs server:manage.",
  input: databaseHostNetworkSchema.extend({
    databaseHostId,
    network: databaseHostNetworkSchema.shape.network.describe(
      "The Docker network; null clears it"
    ),
  }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "write",
  idempotent: true,
  params: (input) => ({
    databaseHostId: input.databaseHostId,
    ...newValues(input, { network: "plain" }),
  }),
  run: async (scope, { databaseHostId: id, ...data }, ctx) => ({
    host: hostView(
      await updateDatabaseHostNetworkFor(scope, id, data, writeViaOf(ctx))
    ),
  }),
});

const deleteDatabaseHost = serverAction({
  id: "databaseHosts.delete",
  mcpName: "delete_database_host",
  mcpTitle: "Remove a database host",
  description:
    "Remove a database host's registration (cannot be undone; the container and its databases stay). Refused while an environment is bound to it. Waits for a strong approval; needs server:manage.",
  input: z.object({ databaseHostId }),
  permission: SERVER_MANAGE,
  strong: true,
  risk: "destructive",
  params: (input) => ({ databaseHostId: input.databaseHostId }),
  run: async (scope, input, ctx) => {
    await deleteDatabaseHostFor(scope, input.databaseHostId, writeViaOf(ctx));
    return {};
  },
});

export const SERVER_ACTIONS: readonly AnyActionDefinition[] = [
  usage,
  authorizedLine,
  freePort,
  preflight,
  runPreflight,
  checkDisk,
  checkKeyLogin,
  moveToKey,
  reinstallKey,
  trustHostKey,
  testConnection,
  createServer,
  updateServer,
  deleteServer,
  bulkDeleteServers,
  listDatabaseHosts,
  createDatabaseHost,
  updateDatabaseHostNetwork,
  deleteDatabaseHost,
];
