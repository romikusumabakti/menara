import { eq, inArray } from "drizzle-orm";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { type AccessScope, projectRoleIn } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionContext,
  ActionEnvironment,
  ActionPermission,
  ActionRisk,
  AgentOutputFilter,
  EnvironmentKind,
  PerInputPermission,
  TargetEnvironment,
} from "@/lib/actions/types";
import { environmentsBuiltFrom } from "@/lib/apps";
import { db } from "@/lib/db";
import { environments, projects } from "@/lib/db/schema";
import { branchSchema } from "@/lib/deploy/validation";
import { SETUP_PERMISSIONS } from "@/lib/permissions";
import {
  type NewEnvironmentPlan,
  newEnvironmentInputSchema,
} from "@/lib/setup/new-environment";
import { environmentSetupInputSchema } from "@/lib/setup/schema";
import { uuidSchema } from "@/lib/validation";
import { listProjectAccessPoliciesFor } from "@/server/services/environment-domains";
import {
  type CopySourceView,
  createEnvironmentSetupFor,
  getCopySourceFor,
  getSetupOptionsFor,
  previewEnvironmentSetupFor,
} from "@/server/services/environment-setup";
import {
  createNewEnvironmentFor,
  detectSetupRepo,
  firstBuildBranches,
  previewNewEnvironmentFor,
  searchSetupRepos,
} from "@/server/services/new-environment";
import {
  getProvisioningFor,
  startProvisioningFor,
} from "@/server/services/provisioning";
import { VARIABLE_ERRORS } from "@/server/services/variables";
import {
  definedParams,
  environmentKindOf,
  strictestKind,
  writeViaOf,
} from "./shared";

// The setup wizard and provisioning as actions (batch 12b): the scope-taking
// cores the setup and provisioning routes call. Provisioning acts on an
// environment, so the agent environment rule guards its start (a run writes
// DNS, Access and the server). Creating an environment needs the setup's
// project rights (environment:create, deploy:configure and run,
// variable:write); the record alone would be project-level (Ruling 27 of
// 12a), but a create also starts the new environment's provisioning, may
// copy another environment's variables (secrets included) and, on the New
// environment page, starts first builds that deploy wherever their branch
// auto-deploys. So an agent's create follows the agent environment rule on
// the strictest kind it reaches: the new environment's, the copy source's
// and those of the environments its first builds deploy to. Detecting
// a repository and searching the CI server's repositories is for whoever may
// register services (admins and the engineer-set roles). Choosing a
// pipeline on the New environment page (`advanced.pipelines`) also needs the
// strong-only org right integration:manage: a preview with one reads under a
// strong-read grant, a create with one waits for a strong approval. Variable
// values never reach an agent: the copy source and a plan list names only,
// and the values an input carries are write-only.

const SETUP: ActionPermission = { project: { ...SETUP_PERMISSIONS } };
const DEPLOY_RUN: ActionPermission = { project: { deploy: ["run"] } };
const ENVIRONMENT_CREATE: ActionPermission = {
  project: { environment: ["create"] },
};
const DEPLOY_CONFIGURE: ActionPermission = {
  project: { deploy: ["configure"] },
};
const PROJECT_READ: ActionPermission = { project: { project: ["read"] } };
const REGISTRANT: ActionPermission = { engineerAnywhere: true };
const INTEGRATION_MANAGE: ActionPermission = {
  org: { integration: ["manage"] },
};

/**
 * The refusals of the setup and provisioning cores, by code (each is an
 * `actionErrors` key): the coded ones the cores throw, the codes a setup
 * refuses with (SETUP_ERRORS), those of a repository's detection, and its
 * variables' (VARIABLE_ERRORS).
 */
export const REFUSALS: Record<string, readonly [ContentfulStatusCode, string]> =
  {
    invalidInput: [400, "The input is invalid"],
    teardownRunning: [409, "The environment is being torn down"],
    provisioningRunning: [409, "Provisioning is already running"],
    provisioningPlanRefused: [422, "The environment cannot be provisioned yet"],
    pipelineForbidden: [403, "Choosing a pipeline needs integration:manage"],
    repoNotFound: [404, "The CI server does not list this repository"],
    repoUnreadable: [400, "Menara cannot read this repository's files"],
    ciUnavailable: [502, "The CI server could not be reached"],
    componentNotInSources: [409, "That service is not a source of the project"],
    nameTaken: [409, "The project already has an environment of this name"],
    domainTaken: [409, "The address is already taken"],
    serverNotFound: [404, "No such server"],
    environmentNameTaken: [
      409,
      "The project already has an environment of this name",
    ],
    environmentSlugTaken: [409, "Another environment has this URL name"],
    environmentSlugAliasTaken: [409, "Another environment used this URL name"],
    backendServiceRequired: [400, "Name the backend service's container"],
    serviceNameInUse: [409, "Another environment uses this container"],
    backupNeedsSharedDb: [
      400,
      "Backing up before a deploy needs a shared database",
    ],
    sharedDeployDir: [409, "Another environment deploys to this directory"],
    passwordVariableMissing: [400, "The database password variable is missing"],
    cloudflareUnavailable: [502, "The Cloudflare account could not be read"],
    domainHostnameTaken: [409, "Another environment uses this hostname"],
    componentKeyTaken: [409, "A service with this key exists"],
    repoLinked: [409, "The repository already builds a service"],
    pipelineFileExists: [
      409,
      "The repository has a pipeline file Menara did not generate",
    ],
    registrationRace: [409, "A service was registered meanwhile"],
    // A new environment's variables (environment-setup#variableIssueError).
    ...VARIABLE_ERRORS,
  };

const environmentId = uuidSchema.describe(
  "The environment's id, from list_environments"
);
const projectId = uuidSchema.describe("The project's id, from list_projects");

/** The environment an environment-id input names, when the person sees it. */
async function environmentById(
  input: { environmentId: string },
  scope: AccessScope
): Promise<TargetEnvironment | null> {
  if (!(await projectRoleIn(scope, { environmentId: input.environmentId }))) {
    return null;
  }
  return {
    id: input.environmentId,
    kind: await environmentKindOf(input.environmentId),
  };
}

/**
 * What an agent's create reaches, as the agent environment rule weighs it
 * (no environment is named: the permission stays the project's): the new
 * environment's kind (its provisioning starts with the create), the copy
 * source's (its variables move into the new one) and, for first builds, the
 * kind of every environment a build of the branch deploys to. A copy
 * source the person does not see is not found.
 */
async function createReach(
  scope: AccessScope,
  input: {
    kind?: EnvironmentKind | null;
    copyFromEnvironmentId?: string | null;
  },
  builds: readonly { componentKey: string; branch: string }[] = []
): Promise<TargetEnvironment | null> {
  const kinds: (EnvironmentKind | null)[] = [input.kind ?? null];
  const source = input.copyFromEnvironmentId;
  if (source) {
    if (!(await projectRoleIn(scope, { environmentId: source }))) return null;
    kinds.push(await environmentKindOf(source));
  }
  const seen = new Set<string>();
  for (const { componentKey, branch } of builds) {
    const key = `${componentKey}\n${branch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const env of await environmentsBuiltFrom(componentKey, branch)) {
      if (env.deploysBuild) kinds.push(env.kind);
    }
  }
  return { id: null, kind: strictestKind(kinds) ?? null };
}

/** The kinds an approval names when a create reaches them (not dev). */
const NAMED_KINDS: ReadonlySet<EnvironmentKind | null> = new Set([
  "release",
  "prod",
  "demo",
  null,
]);

/**
 * The approval's target for a create: the release, prod, demo or unset
 * environments it reaches (its copy source, those its first builds deploy
 * to), as "KEY/slug (kind)", so the approver sees where the call lands; null
 * when it reaches none of them.
 */
async function reachedEnvironments(
  copyFromEnvironmentId: string | null | undefined,
  builds: readonly { componentKey: string; branch: string }[] = []
): Promise<string | null> {
  const ids = new Set<string>();
  if (copyFromEnvironmentId) ids.add(copyFromEnvironmentId);
  const seen = new Set<string>();
  for (const { componentKey, branch } of builds) {
    const key = `${componentKey}\n${branch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const env of await environmentsBuiltFrom(componentKey, branch)) {
      if (env.deploysBuild) ids.add(env.environmentId);
    }
  }
  if (ids.size === 0) return null;
  const rows = await db
    .select({
      projectKey: projects.key,
      slug: environments.slug,
      kind: environments.kind,
    })
    .from(environments)
    .innerJoin(projects, eq(projects.id, environments.projectId))
    .where(inArray(environments.id, [...ids]));
  const named = rows
    .filter((row) => NAMED_KINDS.has(row.kind ?? null))
    .map((row) => `${row.projectKey}/${row.slug} (${row.kind ?? "unset"})`)
    .sort();
  return named.length > 0 ? named.join(", ") : null;
}

type SetupSpec<I extends z.ZodType, O> = {
  id: `${string}.${string}`;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  permission: ActionPermission | PerInputPermission<z.infer<I>>;
  strong?: (input: z.infer<I>) => boolean;
  risk: ActionRisk;
  /**
   * The agent environment rule: on the environment the input names (true),
   * or on what the call reaches (a create).
   */
  environment?:
    | true
    | ((
        input: z.infer<I>,
        scope: AccessScope
      ) => Promise<TargetEnvironment | null>);
  /** The project the input names; absent = none. */
  projectOf?: (input: z.infer<I>) => { projectId: string };
  writeOnlyInputs?: readonly string[];
  idempotent?: boolean;
  outputFilter?: AgentOutputFilter;
  params?: (input: z.infer<I>) => Record<string, string | number | undefined>;
  /** The approval's target (ActionDefinition.summaryTarget). */
  summaryTarget?: (input: z.infer<I>) => Promise<string | null>;
  run(scope: AccessScope, input: z.infer<I>, ctx: ActionContext): Promise<O>;
};

function setupAction<I extends z.ZodType, O>(
  spec: SetupSpec<I, O>
): AnyActionDefinition {
  type In = z.infer<I>;
  const environment: ActionEnvironment = spec.environment
    ? "agentRule"
    : "none";
  const target = spec.projectOf;
  const reach = spec.environment;
  return defineAction({
    id: spec.id,
    area: "environments",
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: spec.input,
    permission: spec.permission,
    strong: spec.strong ?? false,
    environment,
    risk: spec.risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    ...(spec.idempotent && { idempotent: true }),
    ...(spec.outputFilter && { outputFilter: spec.outputFilter }),
    ...(spec.writeOnlyInputs && { writeOnlyInputs: spec.writeOnlyInputs }),
    ...(reach && {
      environmentOf: (input: In, scope: AccessScope) =>
        reach === true
          ? environmentById(input as { environmentId: string }, scope)
          : reach(input, scope),
    }),
    projectOf: async (input: In) => target?.(input) ?? null,
    summary: (input: In) => ({
      titleKey: `actions.${spec.id}`,
      params: definedParams(spec.params?.(input) ?? {}),
    }),
    ...(spec.summaryTarget && { summaryTarget: spec.summaryTarget }),
    run: spec.run,
  });
}

const ofProject = (input: { projectId: string }) => ({
  projectId: input.projectId,
});

/** A copy source as an agent sees it: its variables by name, never a value. */
function copySourceForAgent(source: CopySourceView) {
  return {
    ...source,
    variables: source.variables.map(
      ({ value: _value, ...variable }) => variable
    ),
  };
}

/** A New environment plan without the values of its variables. */
function planForAgent(plan: NewEnvironmentPlan) {
  return {
    ...plan,
    setup: {
      ...plan.setup,
      variables: plan.setup.variables.map(({ value: _value, ...v }) => v),
    },
  };
}

const choosesPipelines = (input: {
  advanced?: { pipelines?: readonly unknown[] } | undefined;
}) => (input.advanced?.pipelines?.length ?? 0) > 0;

// Choosing a pipeline takes the strong-only org right on top of the
// setup's project rights (checked by the core), so a role without it is
// refused before any approval or grant is asked for.
const newEnvironmentPermission: PerInputPermission<
  z.infer<typeof newEnvironmentInputSchema>
> = {
  variants: [SETUP, INTEGRATION_MANAGE],
  of: (input) => (choosesPipelines(input) ? INTEGRATION_MANAGE : SETUP),
};

const newEnvironmentParams = (
  input: z.infer<typeof newEnvironmentInputSchema>
) => ({
  projectId: input.projectId,
  name: input.name,
  kind: input.advanced?.kind ?? undefined,
  serverId: input.serverId ?? undefined,
  ownerId: input.advanced?.ownerId ?? undefined,
  services:
    input.services.map((s) => `${s.componentKey}@${s.branch}`).join(", ") ||
    undefined,
  repos:
    input.repos.map((r) => `${r.repoFullName}@${r.branch}`).join(", ") ||
    undefined,
  copyFromEnvironmentId: input.copyFromEnvironmentId ?? undefined,
  pipelines:
    input.advanced?.pipelines
      ?.map((p) => `${p.repoFullName}: ${p.mode}`)
      .join(", ") || undefined,
  variables:
    input.advanced?.variables?.map((v) => v.name).join(", ") || undefined,
});

/** What an agent's New environment create reaches (createReach). */
async function newEnvironmentReach(
  input: z.infer<typeof newEnvironmentInputSchema>,
  scope: AccessScope
): Promise<TargetEnvironment | null> {
  return createReach(
    scope,
    {
      kind: input.advanced?.kind,
      copyFromEnvironmentId: input.copyFromEnvironmentId,
    },
    await firstBuildBranches(input)
  );
}

const CREATE_RULE =
  "Follows the agent environment rule on the strictest kind the create reaches: the new environment's (an environment without a kind counts as unset, so give dev), the copy source's";

const NEW_ENVIRONMENT_INPUT =
  "The New environment page's short input: projectId, name, the registered services (componentKey + branch) and/or CI repositories (ciConnectionId + repoFullName + branch; an unregistered one is registered as a new service) to deploy, needsDatabase, address (null: none; label '' = <project key>-<slug>), and optionally slug, copyFromEnvironmentId, serverId and advanced overrides. advanced.pipelines (a repository's pipeline mode and build spec) needs integration:manage.";

// --- provisioning --------------------------------------------------------------

const getProvisioning = setupAction({
  id: "provisioning.get",
  outputFilter: { secretLines: ["lastError"] },
  mcpName: "get_provisioning",
  mcpTitle: "Get an environment's provisioning",
  description:
    "An environment's provisioning: the recorded steps and their status, a preview of the plan from today's settings, the running provisioning run (activeRunId) and whether the Deploys page offers to provision. Needs deploy:run on the environment.",
  input: z.object({ environmentId }),
  permission: DEPLOY_RUN,
  risk: "read",
  environment: true,
  run: async (scope, input) => getProvisioningFor(scope, input.environmentId),
});

const startProvisioning = setupAction({
  id: "provisioning.start",
  mcpName: "start_provisioning",
  mcpTitle: "Provision an environment",
  description:
    "Start provisioning an environment: its database, the tunnel DNS and Access app of its domain, then deploying its targets' newest builds, in a background run (follow it with get_run). One run at a time; refused while the environment is being torn down. Needs deploy:run; follows the agent environment rule.",
  input: z.object({ environmentId }),
  permission: DEPLOY_RUN,
  risk: "write",
  environment: true,
  params: (input) => ({ environmentId: input.environmentId }),
  run: async (scope, input, ctx) =>
    startProvisioningFor(scope, input.environmentId, writeViaOf(ctx)),
});

// --- the setup wizard's reads -------------------------------------------------------

const detect = setupAction({
  id: "setup.detect",
  mcpName: "detect_setup_repository",
  mcpTitle: "Detect a repository for setup",
  description:
    "Read a CI repository's compose file on a branch and report what an environment can deploy from it: the compose file and overrides, its runtime services and ports, the Dockerfiles, the pipeline file's kind and the suggested entry service. For admins and engineers (who may register services).",
  input: z.object({
    connectionId: uuidSchema.describe(
      "The CI connection's id, from search_setup_repositories"
    ),
    repo: z
      .string()
      .min(3)
      .max(300)
      .describe("The repository's full name, e.g. acme/web"),
    branch: branchSchema.describe("The branch to read, e.g. main"),
  }),
  permission: REGISTRANT,
  risk: "read",
  run: async (scope, input) =>
    detectSetupRepo(input.connectionId, input.repo, input.branch, scope),
});

const repos = setupAction({
  id: "setup.repos",
  mcpName: "search_setup_repositories",
  mcpTitle: "Search the CI repositories",
  description:
    "Search the CI server's repositories by name (case-insensitive, at most 50): each with its CI connection, its main branch and the service that already builds it (null: unregistered). For admins and engineers (who may register services).",
  input: z.object({
    q: z
      .string()
      .max(200)
      .default("")
      .describe("Part of the repository name; empty lists all"),
  }),
  permission: REGISTRANT,
  risk: "read",
  run: async (scope, input) => ({
    repos: await searchSetupRepos(input.q, scope),
  }),
});

const options = setupAction({
  id: "setup.options",
  mcpName: "get_setup_options",
  mcpTitle: "Get the setup options of a project",
  description:
    "What a new environment of a project may use: the servers you may place it on, the registered DNS zones and the remote tunnels (ids and names). Needs environment:create on the project.",
  input: z.object({ projectId }),
  permission: ENVIRONMENT_CREATE,
  risk: "read",
  projectOf: ofProject,
  run: async (scope, input, ctx) =>
    getSetupOptionsFor(scope, input.projectId, writeViaOf(ctx)),
});

const accessPolicies = setupAction({
  id: "setup.accessPolicies",
  mcpName: "list_setup_access_policies",
  mcpTitle: "List the Access policies for a new address",
  description:
    "The Cloudflare Access policies a new environment's address may be behind (ids and names; public ones only for those who may publish). Needs deploy:configure on the project.",
  input: z.object({ projectId }),
  permission: DEPLOY_CONFIGURE,
  risk: "read",
  projectOf: ofProject,
  run: async (scope, input, ctx) => ({
    policies: await listProjectAccessPoliciesFor(
      scope,
      input.projectId,
      writeViaOf(ctx)
    ),
  }),
});

const copySource = setupAction({
  id: "setup.copySource",
  mcpName: "get_setup_copy_source",
  mcpTitle: "Get what a copy of an environment takes",
  description:
    "What a new environment copied from this one takes: its deploy targets, server, database kind and host, domain kind, zone and Access policy, and its variables by name and kind (only with variable:read; never a value: whether one is set and whether a copy takes it). Needs project:read on the environment.",
  input: z.object({ environmentId }),
  permission: PROJECT_READ,
  risk: "read",
  environment: true,
  run: async (scope, input) =>
    copySourceForAgent(await getCopySourceFor(scope, input.environmentId)),
});

// --- the setup wizard's writes ---------------------------------------------------

const SETUP_INPUT_DESCRIPTION =
  "The whole setup: projectId, name, server.serverId, targets (one per service: componentKey, sourceBranch, deployDir, services, ...), services (container names by role; a backend one is required), database, variables (name, kind plain/secret/generated, value), domain, and optionally slug, kind, ownerId, copyFromEnvironmentId (copies its variables server-side; values never come back).";

const preview = setupAction({
  id: "setup.preview",
  mcpName: "preview_environment_setup",
  mcpTitle: "Preview an environment setup",
  description: `Run every check of create_environment_setup without writing: the issues (field + code) the create would refuse with, the provisioning plan, what it would create, the suggested entry port and container names, and the URL name. Needs environment:create, deploy:configure and run, and variable:write on the project. ${SETUP_INPUT_DESCRIPTION}`,
  input: environmentSetupInputSchema,
  permission: SETUP,
  risk: "read",
  projectOf: ofProject,
  writeOnlyInputs: ["variables[].value"],
  run: async (scope, input, ctx) =>
    previewEnvironmentSetupFor(scope, input, writeViaOf(ctx)),
});

const create = setupAction({
  id: "setup.create",
  mcpName: "create_environment_setup",
  mcpTitle: "Create an environment from a setup",
  description: `Create an environment with its deploy targets, containers, variables, database binding and domain in one step, then start its provisioning (runId; provisioningError when it did not start). Refused with the first issue preview_environment_setup reports. Needs environment:create, deploy:configure and run, and variable:write on the project. ${CREATE_RULE}. ${SETUP_INPUT_DESCRIPTION}`,
  input: environmentSetupInputSchema,
  permission: SETUP,
  risk: "write",
  environment: (input, scope) => createReach(scope, input),
  projectOf: ofProject,
  summaryTarget: (input) => reachedEnvironments(input.copyFromEnvironmentId),
  writeOnlyInputs: ["variables[].value"],
  params: (input) => ({
    projectId: input.projectId,
    name: input.name,
    serverId: input.server.serverId,
    kind: input.kind ?? undefined,
    services: input.targets.map((t) => t.componentKey).join(", "),
    variables: input.variables.map((v) => v.name).join(", ") || undefined,
  }),
  run: async (scope, input, ctx) =>
    createEnvironmentSetupFor(scope, input, writeViaOf(ctx)),
});

const newEnvironmentPreview = setupAction({
  id: "setup.newEnvironmentPreview",
  mcpName: "preview_new_environment",
  mcpTitle: "Preview a new environment",
  description: `Resolve the New environment page's input into a full setup without writing: the plan (the services it would register, the setup with its variables by name, the server, port, database and URL, and any issues) and, when the plan has none, the setup's preview. Choosing a pipeline (advanced.pipelines) reads under a strong-read grant. ${NEW_ENVIRONMENT_INPUT}`,
  input: newEnvironmentInputSchema,
  permission: newEnvironmentPermission,
  strong: choosesPipelines,
  risk: "read",
  projectOf: ofProject,
  writeOnlyInputs: ["advanced.variables[].value"],
  run: async (scope, input, ctx) => {
    const { plan, preview: setup } = await previewNewEnvironmentFor(
      scope,
      input,
      writeViaOf(ctx)
    );
    return { plan: planForAgent(plan), preview: setup };
  },
});

const newEnvironment = setupAction({
  id: "setup.newEnvironment",
  mcpName: "create_new_environment",
  mcpTitle: "Create a new environment",
  description: `Create an environment from the New environment page's input: registers the new repositories as services (committing a generated pipeline file), adds the environment's branch to generated services, creates the environment, starts its provisioning and the first builds. Partial failures come back in buildFailures and pipelineFileFailures. Choosing a pipeline (advanced.pipelines) waits for a strong approval. ${CREATE_RULE} and those of the environments the first builds deploy to (every environment whose target auto-deploys a service's branch). ${NEW_ENVIRONMENT_INPUT}`,
  input: newEnvironmentInputSchema,
  permission: newEnvironmentPermission,
  strong: choosesPipelines,
  risk: "write",
  environment: newEnvironmentReach,
  projectOf: ofProject,
  writeOnlyInputs: ["advanced.variables[].value"],
  params: newEnvironmentParams,
  summaryTarget: async (input) =>
    reachedEnvironments(
      input.copyFromEnvironmentId,
      await firstBuildBranches(input)
    ),
  run: async (scope, input, ctx) =>
    createNewEnvironmentFor(scope, input, writeViaOf(ctx)),
});

export const SETUP_ACTIONS: readonly AnyActionDefinition[] = [
  getProvisioning,
  startProvisioning,
  detect,
  repos,
  options,
  accessPolicies,
  copySource,
  preview,
  create,
  newEnvironmentPreview,
  newEnvironment,
];
