import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionContext,
  ActionPermission,
  ActionRisk,
  AgentOutputFilter,
  PerInputPermission,
  TargetEnvironment,
} from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import { withoutCredentials } from "@/lib/activity-names";
import type { Environment } from "@/lib/db/schema";
import { listRemoteTunnels, listZones } from "@/lib/domains/repository";
import {
  adoptDomainInputSchema,
  domainInputSchema,
} from "@/lib/domains/validation";
import {
  AGENT_ENVIRONMENT_RULE,
  resolveProject,
  unknownName,
} from "@/lib/mcp/tool-kit";
import {
  environmentTarget,
  type OperationEnvironment,
} from "@/lib/mcp/tools/operations";
import { ENTRY_PORT_RANGE } from "@/lib/provisioning/ports";
import type { ActionResponse } from "@/lib/types";
import {
  environmentInputSchema,
  environmentStorageSchema,
  environmentUpdateSchema,
} from "@/lib/validation";
import { setDbClientAccessFor } from "@/server/services/db-client-access";
import { setAssistantDbAccessFor } from "@/server/services/environment-assistant-db";
import {
  adoptEnvironmentDomainFor,
  deleteEnvironmentDomainFor,
  getEnvironmentDomainFor,
  listDomainAccessPoliciesFor,
  putEnvironmentDomainFor,
} from "@/server/services/environment-domains";
import {
  getEnvironmentStorageFor,
  removeEnvironmentStorageFor,
  saveEnvironmentStorageFor,
  testEnvironmentStorageFor,
} from "@/server/services/environment-storage";
import {
  cancelTeardownFor,
  getTeardownFor,
  retryTeardownFor,
  startTeardownFor,
} from "@/server/services/environment-teardown";
import {
  createEnvironmentFor,
  deleteEnvironmentFor,
  listFavoriteEnvironmentsFor,
  setEnvironmentFavoriteFor,
  updateEnvironmentFor,
} from "@/server/services/environments";
import { byProjectAndSlug, environmentOfCall } from "./operation";
import {
  definedParams,
  environmentKindOf,
  newValues,
  parsedOrRefused,
  plainSummary,
  refusingCoded,
  type SummaryValue,
  toolRefused,
  urlForApproval,
  viewerRef,
  writeViaOf,
} from "./shared";

// Environments as actions: creating, editing and deleting one, its full
// teardown, its domain, its object storage and the database access toggles
// (the Assistant's read-only login, the DB client's logins), on the cores
// the environment pages call (the `…For(scope)` variants: same permission
// and activity row, plus the agent's via). What the UI asks a strong
// sign-in for (org server:manage: deleting from Menara, the access toggles,
// a rebind or the production mark, publishing a domain; the storage
// credentials; production teardowns and escrowed variables) is `strong`:
// the agent's call waits for an approval decided with a strong sign-in,
// which the core reads back as its strong sign-in. A delete, a teardown
// start, a domain or storage removal cannot be undone (approval); the
// approval of a teardown is its typed confirm. Creating an environment
// changes the project, so no environment rule applies to it.

type Where = { project: string; environment: string };

const target = (where: Where) => `${where.project}/${where.environment}`;

const project = (
  perms: Extract<ActionPermission, { project: unknown }>["project"]
): ActionPermission => ({ project: perms });

const SERVER_MANAGE: ActionPermission = { org: { server: ["manage"] } };
const INTEGRATION_MANAGE: ActionPermission = {
  org: { integration: ["manage"] },
};
const ENVIRONMENT_DELETE = project({ environment: ["delete"] });
const ENVIRONMENT_UPDATE = project({ environment: ["update"] });
const DEPLOY_CONFIGURE = project({ deploy: ["configure"] });

type StrongSpec<In> =
  boolean | ((input: In, env?: Pick<TargetEnvironment, "kind">) => boolean);

type EnvSpec<I extends z.ZodType<Where>, O> = {
  id: `${string}.${string}`;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  permission: ActionPermission | PerInputPermission<z.infer<I>>;
  risk: ActionRisk | ((input: z.infer<I>) => ActionRisk);
  strong?: StrongSpec<z.infer<I>>;
  idempotent?: boolean;
  writeOnlyInputs?: readonly string[];
  outputFilter?: AgentOutputFilter;
  /** Display params besides project and environment (never a secret). */
  params?: (input: z.infer<I>) => Record<string, string | number | undefined>;
  run(
    scope: AccessScope,
    env: OperationEnvironment,
    input: z.infer<I>,
    via: WriteVia | undefined
  ): Promise<O>;
};

/** An action on one environment, under the agent environment rule. */
function environmentAction<I extends z.ZodType<Where>, O>(
  spec: EnvSpec<I, O>
): AnyActionDefinition {
  type In = z.infer<I>;
  return defineAction({
    id: spec.id,
    area: "environments",
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: spec.input,
    permission: spec.permission,
    strong: spec.strong ?? false,
    environment: "agentRule",
    risk: spec.risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    ...(spec.idempotent && { idempotent: true }),
    ...(spec.writeOnlyInputs && { writeOnlyInputs: spec.writeOnlyInputs }),
    ...(spec.outputFilter && { outputFilter: spec.outputFilter }),
    environmentOf: async (input: In, scope: AccessScope) => {
      const env = await refusingCoded(() => byProjectAndSlug(scope, input));
      return { id: env.id, kind: await environmentKindOf(env.id) };
    },
    summary: (input: In) => ({
      titleKey: `actions.${spec.id}`,
      params: definedParams({
        project: input.project,
        environment: input.environment,
        ...spec.params?.(input),
      }),
      target: target(input),
      environment: input.environment,
    }),
    run: (scope: AccessScope, input: In, ctx: ActionContext) =>
      refusingCoded(async () =>
        spec.run(
          scope,
          await environmentOfCall(scope, input, ctx),
          input,
          writeViaOf(ctx)
        )
      ),
  });
}

/** A core's ActionResponse refusal ("Environment not found", …) as guidance. */
function responded<T>(tool: string, result: ActionResponse<T>): T | undefined {
  if (!result.success) throw toolRefused(tool, result.message);
  return "data" in result ? result.data : undefined;
}

/** An environment as an agent gets it back: no credential in its URL. */
const environmentView = (env: Environment, projectKey: string) => ({
  id: env.id,
  project: projectKey,
  environment: env.slug,
  name: env.name,
  kind: env.kind,
  url: env.url ? withoutCredentials(env.url) : null,
});

const where = z.object(environmentTarget);

// --- create and update ----------------------------------------------------------

// The environment form's fields, by id as the lists name them (servers by
// list_servers, the owner by list_people, a shared database's host); the
// core validates them as the form's are. The URL is plain text here (the
// core's schema normalizes it).
const {
  projectId: _createProjectId,
  url: _createUrl,
  ...CREATE_FIELDS
} = environmentInputSchema.shape;
const {
  projectId: _updateProjectId,
  url: _updateUrl,
  ...UPDATE_FIELDS
} = environmentUpdateSchema.shape;

const url = z
  .string()
  .trim()
  .max(2048)
  .nullable()
  .optional()
  .describe("Where the app opens in a browser (http or https); empty: none");

const SERVICE_FIELDS_HELP =
  "Fields: name; kind (dev, demo, release, prod); ownerId; url; the backend (backendServerId, backendServiceType docker/systemd/kubernetes, backendServiceName, backendMockTimeApiUrl, backendMockTimeApiKey); the database when hasDatabase (dbServerId, dbServiceType, dbServiceName, dbType postgres/mssql/mysql, dbName, dbUser, dbPassword, dbBackupPath; a shared one: dbKind shared, databaseHostId, dbName, dbRole, dbPasswordVariable); the frontend when hasFrontend (frontendServerId, frontendServiceType, frontendServiceName). Server ids as list_servers returns them. Passwords and the mock-time API key are write-only.";

const createInput = z.object({
  project: environmentTarget.project,
  ...CREATE_FIELDS,
  url,
});

const updateInput = z.object({
  ...environmentTarget,
  moveToProject: environmentTarget.project
    .optional()
    .describe("Move the environment into this project (its key)"),
  ...UPDATE_FIELDS,
  url,
});

type UpdateInput = z.infer<typeof updateInput>;

/** The environment form's write-only fields (passwords, the mock-time key). */
const ENVIRONMENT_SECRETS = ["dbPassword", "backendMockTimeApiKey"] as const;

/**
 * How the approval shows each field an update or create may set: its new
 * value, URLs as origin and path, the write-only ones as changed.
 */
const ENVIRONMENT_SUMMARY_FIELDS = {
  moveToProject: "plain",
  ...Object.fromEntries(
    Object.keys(UPDATE_FIELDS).map((field) => [field, "plain" as const])
  ),
  url: urlForApproval,
  backendMockTimeApiUrl: urlForApproval,
  ...Object.fromEntries(
    ENVIRONMENT_SECRETS.map((field) => [field, "secret" as const])
  ),
} satisfies Record<string, SummaryValue>;

/** The update's fields an agent names. */
const updatedFields = (input: UpdateInput) =>
  Object.keys(input).filter(
    (key) =>
      key !== "project" &&
      key !== "environment" &&
      input[key as keyof UpdateInput] !== undefined
  );

/** Fields any editor may change on a weak sign-in (the rest may rebind). */
const PLAIN_UPDATE_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "slug",
  "kind",
  "ownerId",
  "url",
]);

/**
 * Fields whose change always needs org server:manage: what rebinds a
 * service besides its server (an engineer may move a never-deployed
 * environment to other servers, or into another project where the
 * placement rule admits them), a secret (always a change), a service added
 * or removed.
 */
const ADMIN_UPDATE_FIELDS: ReadonlySet<string> = new Set(
  Object.keys(UPDATE_FIELDS).filter(
    (field) =>
      !PLAIN_UPDATE_FIELDS.has(field) &&
      !["dbServerId", "backendServerId", "frontendServerId"].includes(field)
  )
);

/** Whether the update marks the environment production, or un-marks it. */
const changesProductionMark = (
  input: UpdateInput,
  env?: Pick<TargetEnvironment, "kind">
) =>
  input.kind !== undefined &&
  (!env || (input.kind === "prod") !== (env.kind === "prod"));

/**
 * The update's statement: environment:update, or org server:manage when
 * the input can only be made by an admin or infra (the core checks
 * environment:update too).
 */
const updatePermission: PerInputPermission<UpdateInput> = {
  variants: [ENVIRONMENT_UPDATE, SERVER_MANAGE],
  of: (input, env) =>
    changesProductionMark(input, env) ||
    updatedFields(input).some((field) => ADMIN_UPDATE_FIELDS.has(field))
      ? SERVER_MANAGE
      : ENVIRONMENT_UPDATE,
};

/**
 * Whether the UI could need org server:manage (strong-only) for the update:
 * a rebind (servers, services, database credentials, the mock-time URL, a
 * service added or removed, a move) or the production mark changing.
 * Without the target any kind change counts.
 */
function updateNeedsStrong(
  input: UpdateInput,
  env?: Pick<TargetEnvironment, "kind">
): boolean {
  return (
    updatedFields(input).some((field) => !PLAIN_UPDATE_FIELDS.has(field)) ||
    changesProductionMark(input, env)
  );
}

const createEnvironment = defineAction({
  id: "environments.create",
  area: "environments",
  titleKey: "actions.environments.create",
  mcpName: "create_environment",
  mcpTitle: "Create environment",
  description: `Create an environment (a deployment) in a project: its backend, and optionally its database and frontend, each on a server. Who may place it on which servers follows the servers' placement rule (as in the form). ${SERVICE_FIELDS_HELP} Returns the environment and its slug.`,
  input: createInput,
  // The placement rule always needs environment:create (the core checks
  // project read first, then the placement of each server).
  permission: project({ environment: ["create"] }),
  strong: false,
  environment: "none",
  risk: "write",
  writeOnlyInputs: ENVIRONMENT_SECRETS,
  projectOf: async (input, scope) =>
    refusingCoded(async () => ({
      projectId: (await resolveProject(viewerRef(scope), input.project)).id,
    })),
  summary: (input) => ({
    titleKey: "actions.environments.create",
    params: {
      project: input.project,
      ...newValues(input, ENVIRONMENT_SUMMARY_FIELDS),
    },
    target: input.project,
  }),
  run: (scope, input, ctx) =>
    refusingCoded(async () => {
      const found = await resolveProject(viewerRef(scope), input.project);
      const { project: _key, ...fields } = input;
      const data = parsedOrRefused(environmentInputSchema, {
        ...fields,
        projectId: found.id,
      });
      const created = responded(
        "create_environment",
        await createEnvironmentFor(scope, data, writeViaOf(ctx))
      );
      if (!created) throw toolRefused("create_environment", "Not created");
      return environmentView(created, found.key);
    }),
});

// --- teardown -------------------------------------------------------------------

const escrowInput = {
  confirmEscrowedDeletion: z
    .boolean()
    .optional()
    .describe(
      "Also delete escrowed variables (e.g. a data encryption key, kept nowhere else); org admins only"
    ),
};

/**
 * A teardown's statement: escrowed variables need org integration:manage,
 * a production environment org server:manage, else project
 * environment:delete (the core checks the project statement too).
 */
const teardownPermission: PerInputPermission<{
  confirmEscrowedDeletion?: boolean;
}> = {
  variants: [ENVIRONMENT_DELETE, SERVER_MANAGE, INTEGRATION_MANAGE],
  of: (input, env) => {
    if (input.confirmEscrowedDeletion) return INTEGRATION_MANAGE;
    return env?.kind === "prod" ? SERVER_MANAGE : ENVIRONMENT_DELETE;
  },
};

/** Production and escrowed variables need a strong sign-in in the UI. */
const teardownStrong = (
  input: { confirmEscrowedDeletion?: boolean },
  env?: Pick<TargetEnvironment, "kind">
) => input.confirmEscrowedDeletion === true || !env || env.kind === "prod";

const escrowParams = (input: { confirmEscrowedDeletion?: boolean }) => ({
  confirmEscrowedDeletion: input.confirmEscrowedDeletion ? "true" : undefined,
});

// --- domains --------------------------------------------------------------------

const domainInput = z.object({
  ...environmentTarget,
  kind: z
    .enum(["tunnel", "external"])
    .describe(
      "tunnel: published through the deploy server's remote tunnel; external: a hostname served elsewhere (recorded only)"
    ),
  zone: z
    .string()
    .trim()
    .max(253)
    .optional()
    .describe(
      "tunnel: the zone's name (e.g. example.com), as get_environment_domain lists zones"
    ),
  label: z
    .string()
    .trim()
    .max(63)
    .optional()
    .describe("tunnel: the hostname's label within the zone"),
  accessPolicyId: z
    .string()
    .trim()
    .max(255)
    .nullable()
    .optional()
    .describe(
      "tunnel, required: the Access policy (list_domain_access_policies); null publishes it to everyone (org admins)"
    ),
  entryPort: z
    .number()
    .int()
    .optional()
    .describe(
      `tunnel: the host port the environment's entry point listens on (${ENTRY_PORT_RANGE.from}-${ENTRY_PORT_RANGE.to}; others org admins)`
    ),
  hostname: z
    .string()
    .trim()
    .max(253)
    .optional()
    .describe("external: the hostname"),
});

type DomainActionInput = z.infer<typeof domainInput>;

const inFreePortRange = (port: number) =>
  port >= ENTRY_PORT_RANGE.from && port <= ENTRY_PORT_RANGE.to;

/** Publishing without Access, or outside the free ports, is server:manage. */
const domainNeedsStrong = (input: DomainActionInput) =>
  input.kind === "tunnel" &&
  (input.accessPolicyId === null ||
    (input.entryPort !== undefined && !inFreePortRange(input.entryPort)));

/** Publishing (domainNeedsStrong) is org server:manage's. */
const domainPermission: PerInputPermission<DomainActionInput> = {
  variants: [DEPLOY_CONFIGURE, SERVER_MANAGE],
  of: (input) => (domainNeedsStrong(input) ? SERVER_MANAGE : DEPLOY_CONFIGURE),
};

/** The hostname the input names: label.zone for a tunnel (the approval shows it). */
const domainHostname = (input: DomainActionInput) =>
  input.kind === "tunnel"
    ? input.label && input.zone
      ? `${input.label}.${input.zone}`.toLowerCase()
      : undefined
    : input.hostname;

const sameName = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The core's domain input: the zone by its name (unknown → its valid
 * names); the core's schema refuses a missing field, coded.
 */
async function domainOf(input: DomainActionInput) {
  if (input.kind === "external") {
    return parsedOrRefused(domainInputSchema, {
      kind: "external",
      hostname: input.hostname,
    });
  }
  let zoneId: string | undefined;
  if (input.zone !== undefined) {
    const zones = await listZones();
    const zone = input.zone;
    const found = zones.find((z) => sameName(z.name, zone));
    if (!found) {
      throw unknownName(
        "unknownZone",
        "zone",
        zone,
        zones.map((z) => z.name)
      );
    }
    zoneId = found.id;
  }
  return parsedOrRefused(domainInputSchema, {
    kind: "tunnel",
    zoneId,
    label: input.label,
    accessPolicyId: input.accessPolicyId,
    entryPort: input.entryPort,
  });
}

const adoptInput = z.object({
  ...environmentTarget,
  hostname: z
    .string()
    .trim()
    .max(253)
    .describe(
      "The hostname Cloudflare already publishes through the tunnel (a CNAME into it, under a registered zone)"
    ),
  tunnel: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("The registered remote tunnel, by name or id"),
  service: z
    .string()
    .trim()
    .max(300)
    .describe(
      "The tunnel route's origin, e.g. http://10.0.0.5:8100 (added only when the route is missing)"
    ),
});

/** The registered remote tunnel the input names (by id, else by name). */
async function tunnelIdOf(wanted: string): Promise<string> {
  const tunnels = await listRemoteTunnels();
  const found =
    tunnels.find((t) => t.id === wanted) ??
    tunnels.find((t) => sameName(t.name, wanted));
  if (found) return found.id;
  throw unknownName(
    "unknownTunnel",
    "remote tunnel",
    wanted,
    tunnels.map((t) => t.name)
  );
}

// --- storage --------------------------------------------------------------------

const storageInput = z.object({
  ...environmentTarget,
  ...environmentStorageSchema.shape,
  secretKey: environmentStorageSchema.shape.secretKey.describe(
    "The secret access key (write-only); omit to keep the stored one, allowed only while the location stays the same"
  ),
});

/** The storage settings as the approval shows them (the secret as changed). */
const storageParams = (input: z.infer<typeof storageInput>) =>
  newValues(input, {
    ...Object.fromEntries(
      Object.keys(environmentStorageSchema.shape).map((field) => [
        field,
        "plain" as const,
      ])
    ),
    endpoint: urlForApproval,
    // The key pair is a credential: shown only as changed.
    accessKeyId: "secret",
    secretKey: "secret",
  });

// --- the access toggles ---------------------------------------------------------

function accessToggle(
  id: `${string}.${string}`,
  mcpName: string,
  mcpTitle: string,
  description: string,
  set: (
    scope: AccessScope,
    environmentId: string,
    via: WriteVia | undefined
  ) => Promise<unknown>
): AnyActionDefinition {
  return environmentAction({
    id,
    mcpName,
    mcpTitle,
    description: `${description} Org admins and infra; it waits for the person's approval, given with a strong sign-in. ${AGENT_ENVIRONMENT_RULE}`,
    input: where,
    permission: SERVER_MANAGE,
    risk: "write",
    strong: true,
    idempotent: true,
    run: (scope, env, _input, via) => set(scope, env.id, via),
  });
}

// --- the person's own favorites ----------------------------------------------

/**
 * Starring an environment is the person's own preference, not a change to the
 * environment: it needs only the sign-in (the core refuses an environment the
 * person cannot read), no environment rule, no approval.
 */
function favoriteAction(
  id: "environments.favorite" | "environments.unfavorite",
  mcpName: string,
  mcpTitle: string,
  description: string,
  favorite: boolean
): AnyActionDefinition {
  return defineAction({
    id,
    area: "environments",
    titleKey: `actions.${id}`,
    description,
    input: where,
    permission: { signedIn: true },
    strong: false,
    environment: "none",
    risk: "write",
    idempotent: true,
    mcpName,
    mcpTitle,
    summary: (input: Where) => ({
      titleKey: `actions.${id}`,
      params: { project: input.project, environment: input.environment },
      target: target(input),
    }),
    run: (scope: AccessScope, input: Where) =>
      refusingCoded(async () => {
        const env = await byProjectAndSlug(scope, input);
        return setEnvironmentFavoriteFor(scope, env.id, favorite);
      }),
  });
}

const listFavorites = defineAction({
  id: "environments.listFavorites",
  area: "environments",
  titleKey: "actions.environments.listFavorites",
  description:
    "List the person's own favorite (starred) environments, in the order they starred them: project key, environment slug, names and kind. Environments of a project the person can no longer read are left out.",
  input: z.object({}),
  permission: { signedIn: true },
  strong: false,
  environment: "none",
  risk: "read",
  idempotent: true,
  mcpName: "list_favorite_environments",
  mcpTitle: "List my favorite environments",
  summary: plainSummary("environments.listFavorites"),
  run: async (scope: AccessScope) => ({
    favorites: (await listFavoriteEnvironmentsFor(scope)).map((f) => ({
      project: f.projectKey,
      environment: f.slug,
      name: f.name,
      projectName: f.projectName,
      kind: f.kind,
      favoritedAt: f.favoritedAt,
    })),
  }),
});

export const ENVIRONMENT_ACTIONS: AnyActionDefinition[] = [
  createEnvironment,
  favoriteAction(
    "environments.favorite",
    "favorite_environment",
    "Favorite an environment",
    "Add an environment (by project key and slug) to the person's own favorites. Only environments the person can read; already a favorite is fine.",
    true
  ),
  favoriteAction(
    "environments.unfavorite",
    "unfavorite_environment",
    "Unfavorite an environment",
    "Remove an environment (by project key and slug) from the person's own favorites; not a favorite is fine.",
    false
  ),
  listFavorites,
  environmentAction({
    id: "environments.update",
    mcpName: "update_environment",
    mcpTitle: "Update environment",
    description: `Change an environment's settings; only the fields given change (slug renames its URL name, the old one keeps working). Changing servers, services, database credentials or the mock-time URL, adding or removing a service, moving it, or marking it production or not needs org admins or infra and waits for the person's approval, given with a strong sign-in. ${SERVICE_FIELDS_HELP} ${AGENT_ENVIRONMENT_RULE}`,
    input: updateInput,
    permission: updatePermission,
    risk: "write",
    strong: updateNeedsStrong,
    idempotent: true,
    writeOnlyInputs: ENVIRONMENT_SECRETS,
    params: (input) => newValues(input, ENVIRONMENT_SUMMARY_FIELDS),
    run: async (scope, env, input, via) => {
      const {
        project: _key,
        environment: _slug,
        moveToProject,
        ...fields
      } = input;
      const moveTo = moveToProject
        ? await resolveProject(viewerRef(scope), moveToProject)
        : undefined;
      const data = parsedOrRefused(environmentUpdateSchema, {
        ...fields,
        ...(moveTo && { projectId: moveTo.id }),
      });
      const updated = responded(
        "update_environment",
        await updateEnvironmentFor(scope, env.id, data, via)
      );
      if (!updated) throw toolRefused("update_environment", "Not updated");
      return environmentView(updated, moveTo?.key ?? env.project);
    },
  }),
  environmentAction({
    id: "environments.delete",
    mcpName: "delete_environment",
    mcpTitle: "Remove environment from Menara",
    description: `Remove an environment from Menara only: its settings, deploy targets and variables go; its servers, databases and Cloudflare records stay (start_teardown deletes it for good). Org admins and infra. Refused while it has escrowed variables unless confirmEscrowedDeletion, while a teardown runs, or while the Assistant or DB client still has a database login there (disable it first). It waits for the person's approval, given with a strong sign-in (it cannot be undone). ${AGENT_ENVIRONMENT_RULE}`,
    input: z.object({ ...environmentTarget, ...escrowInput }),
    permission: SERVER_MANAGE,
    risk: "destructive",
    strong: true,
    params: escrowParams,
    run: async (scope, env, input, via) => {
      responded(
        "delete_environment",
        await deleteEnvironmentFor(
          scope,
          env.id,
          { confirmEscrowedDeletion: input.confirmEscrowedDeletion },
          via
        )
      );
      return { deleted: true };
    },
  }),
  environmentAction({
    id: "teardown.get",
    mcpName: "get_teardown",
    mcpTitle: "Get teardown",
    description:
      "An environment's teardown (deleting it for good): its steps with their status and last error, whether it is running, whether it can still be canceled, and its newest run (follow with get_run). null when none was started.",
    input: where,
    permission: project({ project: ["read"] }),
    risk: "read",
    idempotent: true,
    outputFilter: { secretLines: ["lastError"] },
    run: (scope, env) => getTeardownFor(scope, env.id),
  }),
  environmentAction({
    id: "teardown.start",
    mcpName: "start_teardown",
    mcpTitle: "Delete environment for good",
    description: `Delete an environment for good: archive it, bring its services down, remove its databases, domain and Cloudflare records, then its rows (a run to follow with get_run; get_teardown shows the steps). A production environment only for org admins. Escrowed variables block it unless confirmEscrowedDeletion. It waits for the person's approval, which is its typed confirm (it cannot be undone). ${AGENT_ENVIRONMENT_RULE}`,
    input: z.object({ ...environmentTarget, ...escrowInput }),
    permission: teardownPermission,
    risk: "destructive",
    strong: teardownStrong,
    params: escrowParams,
    run: async (scope, env, input, via) =>
      startTeardownFor(
        scope,
        env.id,
        { confirmEscrowedDeletion: input.confirmEscrowedDeletion },
        via
      ),
  }),
  environmentAction({
    id: "teardown.retry",
    mcpName: "retry_teardown",
    mcpTitle: "Retry teardown",
    description: `Resume a stopped teardown at its first step not done (no new plan). With confirmEscrowedDeletion (org admins) its delete step may also delete escrowed variables, which waits for the person's approval. Returns the run to follow with get_run. ${AGENT_ENVIRONMENT_RULE}`,
    input: z.object({ ...environmentTarget, ...escrowInput }),
    permission: teardownPermission,
    risk: (input) => (input.confirmEscrowedDeletion ? "destructive" : "write"),
    strong: (input, env) =>
      input.confirmEscrowedDeletion === true || !env || env.kind === "prod",
    params: escrowParams,
    run: (scope, env, input, via) =>
      retryTeardownFor(
        scope,
        env.id,
        { confirmEscrowedDeletion: input.confirmEscrowedDeletion },
        via
      ),
  }),
  environmentAction({
    id: "teardown.cancel",
    mcpName: "cancel_teardown",
    mcpTitle: "Cancel teardown",
    description: `Cancel a teardown that has only checked and archived (get_teardown: cancelable); the environment takes deploys again. A stack it stopped stays stopped. ${AGENT_ENVIRONMENT_RULE}`,
    input: where,
    permission: {
      variants: [ENVIRONMENT_DELETE, SERVER_MANAGE],
      of: (_input, env) =>
        env?.kind === "prod" ? SERVER_MANAGE : ENVIRONMENT_DELETE,
    },
    risk: "write",
    strong: (_input, env) => !env || env.kind === "prod",
    run: (scope, env, _input, via) => cancelTeardownFor(scope, env.id, via),
  }),
  environmentAction({
    id: "domains.get",
    mcpName: "get_environment_domain",
    mcpTitle: "Get environment domain",
    description:
      "An environment's public domain (tunnel or external hostname, its Access policy, whether it is provisioned), its entry port, and the zones a tunnel domain may use.",
    input: where,
    permission: project({ deploy: ["view"] }),
    risk: "read",
    idempotent: true,
    run: (scope, env) => getEnvironmentDomainFor(scope, env.id),
  }),
  environmentAction({
    id: "domains.accessPolicies",
    mcpName: "list_domain_access_policies",
    mcpTitle: "List domain Access policies",
    description:
      "The Cloudflare Access policies a tunnel domain of the environment may use (id and name; public ones are not listed for agents).",
    input: where,
    permission: DEPLOY_CONFIGURE,
    risk: "read",
    idempotent: true,
    run: async (scope, env) => ({
      policies: await listDomainAccessPoliciesFor(scope, env.id),
    }),
  }),
  environmentAction({
    id: "domains.add",
    mcpName: "set_environment_domain",
    mcpTitle: "Set environment domain",
    description: `Set an environment's public domain while it is not provisioned yet: a tunnel hostname (zone, label, Access policy, entry port; Menara provisions it later) or an external hostname (recorded only). Publishing without an Access policy or on a port outside the free range is for org admins and waits for the person's approval, given with a strong sign-in. ${AGENT_ENVIRONMENT_RULE}`,
    input: domainInput,
    permission: domainPermission,
    risk: "write",
    strong: domainNeedsStrong,
    idempotent: true,
    params: (input) => ({
      kind: input.kind,
      hostname: domainHostname(input),
      entryPort: input.kind === "tunnel" ? input.entryPort : undefined,
      public:
        input.kind === "tunnel" && input.accessPolicyId === null
          ? "true"
          : undefined,
    }),
    run: async (scope, env, input, via) =>
      putEnvironmentDomainFor(scope, env.id, await domainOf(input), via),
  }),
  environmentAction({
    id: "domains.adopt",
    mcpName: "adopt_environment_domain",
    mcpTitle: "Adopt environment domain",
    description: `Record a hostname Cloudflare already publishes through a registered remote tunnel as the environment's domain (so its teardown removes it); its Access app is recorded, never created, and the tunnel route is added only when missing. Only for an environment without a domain. Org admins and infra; it waits for the person's approval, given with a strong sign-in. ${AGENT_ENVIRONMENT_RULE}`,
    input: adoptInput,
    permission: SERVER_MANAGE,
    risk: "write",
    strong: true,
    params: (input) => ({
      hostname: input.hostname,
      tunnel: input.tunnel,
      service: urlForApproval(input.service),
    }),
    run: async (scope, env, input, via) =>
      adoptEnvironmentDomainFor(
        scope,
        env.id,
        parsedOrRefused(adoptDomainInputSchema, {
          hostname: input.hostname,
          remoteTunnelId: await tunnelIdOf(input.tunnel),
          service: input.service,
        }),
        via
      ),
  }),
  environmentAction({
    id: "domains.remove",
    mcpName: "remove_environment_domain",
    mcpTitle: "Remove environment domain",
    description: `Remove an environment's domain while it is not provisioned yet (a provisioned one goes with the teardown). It waits for the person's approval (it cannot be undone). ${AGENT_ENVIRONMENT_RULE}`,
    input: where,
    permission: DEPLOY_CONFIGURE,
    risk: "destructive",
    idempotent: true,
    run: async (scope, env, _input, via) => ({
      removed: await deleteEnvironmentDomainFor(scope, env.id, via),
    }),
  }),
  environmentAction({
    id: "storage.get",
    mcpName: "get_environment_storage",
    mcpTitle: "Get environment storage",
    description:
      "An environment's object storage (S3): endpoint, region, bucket, key prefix, access key id, path-style addressing, whether a secret is stored (never the secret), and whether it lies in the instance backup destination. null when none is set.",
    input: where,
    permission: project({ project: ["read"] }),
    risk: "read",
    idempotent: true,
    run: (scope, env) => getEnvironmentStorageFor(scope, env.id),
  }),
  environmentAction({
    id: "storage.update",
    mcpName: "set_environment_storage",
    mcpTitle: "Set environment storage",
    description: `Set an environment's object storage (S3), replacing the one it has. The secret key is write-only: omit it to keep the stored one, which only works while the location (endpoint, region, bucket, prefix, access key id, addressing) stays the same. Never inside the instance backup destination. It waits for the person's approval, given with a strong sign-in. ${AGENT_ENVIRONMENT_RULE}`,
    input: storageInput,
    permission: ENVIRONMENT_UPDATE,
    risk: "write",
    strong: true,
    idempotent: true,
    writeOnlyInputs: ["secretKey"],
    params: storageParams,
    run: (scope, env, input, via) => {
      const { project: _key, environment: _slug, ...storage } = input;
      return saveEnvironmentStorageFor(scope, env.id, storage, via);
    },
  }),
  environmentAction({
    id: "storage.test",
    mcpName: "test_environment_storage",
    mcpTitle: "Test environment storage",
    // No lasting effect, but the UI asks a strong sign-in (it may use the
    // stored secret): a non-read, so the strong approval is asked (reads
    // never ask, Ruling 5).
    description: `Probe object storage settings without saving them: lists under the key prefix as the explorer would. Without secretKey the stored secret is used, only with its stored location. Answers ok, or the probe's error. It waits for the person's approval, given with a strong sign-in. ${AGENT_ENVIRONMENT_RULE}`,
    input: storageInput,
    permission: ENVIRONMENT_UPDATE,
    risk: "write",
    strong: true,
    idempotent: true,
    writeOnlyInputs: ["secretKey"],
    outputFilter: { secretLines: ["message"] },
    params: storageParams,
    run: (scope, env, input, via) => {
      const { project: _key, environment: _slug, ...storage } = input;
      return testEnvironmentStorageFor(scope, env.id, storage, via);
    },
  }),
  environmentAction({
    id: "storage.remove",
    mcpName: "remove_environment_storage",
    mcpTitle: "Remove environment storage",
    description: `Remove an environment's object storage settings and their stored secret (the bucket itself stays). It waits for the person's approval, given with a strong sign-in (it cannot be undone). ${AGENT_ENVIRONMENT_RULE}`,
    input: where,
    permission: ENVIRONMENT_UPDATE,
    risk: "destructive",
    strong: true,
    idempotent: true,
    run: async (scope, env, _input, via) => ({
      removed: await removeEnvironmentStorageFor(scope, env.id, via),
    }),
  }),
  accessToggle(
    "assistantDb.enable",
    "enable_assistant_db_access",
    "Enable Assistant database access",
    "Give the environment's database a read-only login (the DB client's read level uses it): Menara creates it on the database server.",
    (scope, environmentId, via) =>
      setAssistantDbAccessFor(scope, environmentId, true, via)
  ),
  accessToggle(
    "assistantDb.disable",
    "disable_assistant_db_access",
    "Disable Assistant database access",
    "Turn the environment's read-only database login off and drop it on the database server; read sessions on it close.",
    (scope, environmentId, via) =>
      setAssistantDbAccessFor(scope, environmentId, false, via)
  ),
  accessToggle(
    "dbClient.enableAccess",
    "enable_db_client_access",
    "Enable DB client access",
    "Turn the DB client on for the environment's database: Menara creates its full and data logins on the database server and proves them.",
    (scope, environmentId, via) =>
      setDbClientAccessFor(scope, environmentId, true, via)
  ),
  accessToggle(
    "dbClient.disableAccess",
    "disable_db_client_access",
    "Disable DB client access",
    "Turn the DB client off for the environment's database and drop its logins; open full and data sessions close (rolling back what they held).",
    (scope, environmentId, via) =>
      setDbClientAccessFor(scope, environmentId, false, via)
  ),
];
