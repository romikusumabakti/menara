import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { type AccessScope, can, projectRoleIn } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionArea,
  ActionContext,
  ActionPermission,
  ActionRisk,
  AgentOutputFilter,
  EnvironmentKind,
  PerInputPermission,
  TargetEnvironment,
} from "@/lib/actions/types";
import { componentTargetBranches, environmentsBuiltFrom } from "@/lib/apps";
import { serviceLogTail } from "@/lib/assistant/tools/data";
import { buildSpecSchema } from "@/lib/ci/build-spec";
import { registerServicesSchema } from "@/lib/ci/registration";
import { branchSchema, componentKeySchema } from "@/lib/deploy/validation";
import { uuidSchema } from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import {
  getActiveComponentBuildFor,
  getServicePageFor,
  listAllServicesFor,
  listServicesOverviewFor,
  previewPipeline,
  registerServicesFor,
  retryPipelineFileCommitFor,
  rotateNotifySecretFor,
  triggerComponentBuildFor,
} from "@/server/services/apps";
import {
  AGENT_LOG_LINES,
  cancelComponentPipelineFor,
  getComponentPipelineFor,
  getComponentPipelineLogFor,
  listComponentPipelinesFor,
  restartComponentPipelineFor,
  UI_LOG_LINES,
} from "@/server/services/ci-pipelines";
import { definedParams, strictestKind, writeViaOf } from "./shared";

// The service catalog as actions (batch 12b), on the scope-taking cores the
// service catalog routes call. Listing services is for everyone who works
// with projects; the overview and a service's page are the strong-only org
// right integration:manage, so an agent reads them under a strong-read
// grant. Registering services is for admins and the engineer-set roles; a
// generated pipeline (Menara commits its build spec) also takes
// integration:manage and waits for a strong approval. Committing the
// pipeline file again overwrites the repository's file and rotating the
// notify secret replaces the old one: both are strong and cannot be undone.
// The rotated secret never comes back. Starting a build and reading the
// running one belong to deploys: an integration manager may build or read
// any branch (asIntegrationManager: strong), anyone else a branch an
// environment's deploy target deploys from, where they run (build) or view
// (read) deploys. A build deploys wherever a target auto-deploys that branch,
// so its environment rule weighs the strictest such environment.

const PROJECT_READ: ActionPermission = { project: { project: ["read"] } };
const REGISTRANT: ActionPermission = { engineerAnywhere: true };
const INTEGRATION_MANAGE: ActionPermission = {
  org: { integration: ["manage"] },
};
const DEPLOY_RUN: ActionPermission = { project: { deploy: ["run"] } };
const DEPLOY_VIEW: ActionPermission = { project: { deploy: ["view"] } };

/**
 * The refusals of the service catalog cores, by code (each is an
 * `actionErrors` key).
 */
export const REFUSALS: Record<string, [ContentfulStatusCode, string]> = {
  invalidInput: [400, "The input is invalid"],
  ciUnavailable: [502, "The CI server could not be reached"],
  componentKeyTaken: [409, "A service with this key exists"],
  repoLinked: [409, "The repository already builds a service"],
  pipelineFileExists: [
    409,
    "The repository has a pipeline file Menara did not generate",
  ],
  pipelineForbidden: [403, "Choosing a pipeline needs integration:manage"],
  registrationRace: [409, "A service was registered meanwhile"],
  componentNotActivated: [409, "The service has no CI repository"],
  pipelineFiltered: [
    422,
    "The pipeline config's `when` filter excludes this branch",
  ],
  notifySecretNotRotated: [502, "The notify secret was not rotated"],
  notifySecretOutOfSync: [
    502,
    "The CI server and Menara hold different notify secrets",
  ],
  pipelineNotGenerated: [409, "The service does not use a generated pipeline"],
  branchNotBuilt: [400, "The build spec does not build this branch"],
  serviceBuildNeedsEnvironment: [
    400,
    "Name the environment whose deploy target builds this branch",
  ],
  branchListUnavailable: [409, "The repository's branches could not be read"],
};

function refused(code: keyof typeof REFUSALS): never {
  const [status, message] = REFUSALS[code] ?? [400, ""];
  throw new CodedHTTPException(status, code, message);
}

const componentKey = componentKeySchema.describe(
  "The service's key, from list_service_catalog"
);
const branch = branchSchema.describe("The branch, e.g. main");
const asIntegrationManager = z
  .boolean()
  .optional()
  .describe(
    "Act as an integration manager (integration:manage, admins): any branch, behind a strong approval or strong-read grant. Leave out to act through your project rights"
  );

type CatalogSpec<I extends z.ZodType, O> = {
  id: `${string}.${string}`;
  area?: ActionArea;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  permission: ActionPermission | PerInputPermission<z.infer<I>>;
  strong: boolean | ((input: z.infer<I>) => boolean);
  risk: ActionRisk;
  idempotent?: boolean;
  outputFilter?: AgentOutputFilter;
  projectOf?: (
    input: z.infer<I>,
    scope: AccessScope
  ) => Promise<{ projectId: string } | null>;
  params?: (input: z.infer<I>) => Record<string, string | number | undefined>;
  run(scope: AccessScope, input: z.infer<I>, ctx: ActionContext): Promise<O>;
};

/** A service catalog action: no environment rule, no project of its own. */
function catalogAction<I extends z.ZodType, O>(
  spec: CatalogSpec<I, O>
): AnyActionDefinition {
  type In = z.infer<I>;
  return defineAction({
    id: spec.id,
    area: spec.area ?? "admin",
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
    ...(spec.outputFilter && { outputFilter: spec.outputFilter }),
    // A project read names no project: any visible one will do.
    projectOf: spec.projectOf ?? (async () => null),
    summary: (input: In) => ({
      titleKey: `actions.${spec.id}`,
      params: definedParams(spec.params?.(input) ?? {}),
    }),
    run: spec.run,
  });
}

// --- reads -------------------------------------------------------------------------

const list = catalogAction({
  id: "serviceCatalog.list",
  mcpName: "list_service_catalog",
  mcpTitle: "List the registered services",
  description:
    "List every registered service: key, repository, CI connection, pipeline mode and build spec, the notify secret's name (never its value) and each branch's last pipeline file commit. For everyone who works with projects.",
  input: z.object({}),
  permission: PROJECT_READ,
  strong: false,
  risk: "read",
  run: async (scope) => ({ services: await listAllServicesFor(scope) }),
});

const overview = catalogAction({
  id: "serviceCatalog.overview",
  mcpName: "get_service_catalog_overview",
  mcpTitle: "Get the services overview",
  description:
    "Admin › Services: every service with its CI connection, how many projects and environments use it and its last build. Needs integration:manage (admins); reads under a strong-read grant.",
  input: z.object({}),
  permission: INTEGRATION_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, _input, ctx) => ({
    services: await listServicesOverviewFor(scope, writeViaOf(ctx)),
  }),
});

const get = catalogAction({
  id: "serviceCatalog.get",
  mcpName: "get_catalog_service",
  mcpTitle: "Get a registered service",
  description:
    "A service's page: its settings, last build, and the projects and environments that use it. Needs integration:manage (admins); reads under a strong-read grant.",
  input: z.object({ componentKey }),
  permission: INTEGRATION_MANAGE,
  strong: true,
  risk: "read",
  run: async (scope, input, ctx) =>
    getServicePageFor(scope, input.componentKey, writeViaOf(ctx)),
});

const pipelinePreview = catalogAction({
  id: "serviceCatalog.pipelinePreview",
  mcpName: "preview_service_pipeline",
  mcpTitle: "Preview a generated pipeline",
  description:
    "The .woodpecker.yaml Menara would generate for a service key and build spec (images, checks, bundle files, branches). Writes nothing. For admins and engineers (who may register services).",
  input: z.object({ componentKey, buildSpec: buildSpecSchema }),
  permission: REGISTRANT,
  strong: false,
  risk: "read",
  run: async (scope, input) =>
    previewPipeline(input.componentKey, input.buildSpec, scope),
});

const activeBuild = catalogAction({
  id: "serviceCatalog.activeBuild",
  area: "deploys",
  mcpName: "get_active_service_build",
  mcpTitle: "Get a branch's running build",
  description:
    "The newest pending or running CI pipeline of a service's branch (number and link), or null. Needs deploy:view in a project with a deploy target of the service on that branch, or integration:manage with asIntegrationManager (any branch; reads under a strong-read grant).",
  input: z.object({ componentKey, branch, asIntegrationManager }),
  permission: {
    variants: [DEPLOY_VIEW, INTEGRATION_MANAGE],
    of: (input: { asIntegrationManager?: boolean }) =>
      input.asIntegrationManager ? INTEGRATION_MANAGE : DEPLOY_VIEW,
  },
  strong: (input) => input.asIntegrationManager === true,
  risk: "read",
  run: async (scope, input, ctx) => ({
    build: await getActiveComponentBuildFor(
      scope,
      input.componentKey,
      input.branch,
      writeViaOf(ctx)
    ),
  }),
});

// CI pipelines of a branch that have not become a registered build (batch 16):
// the same rights as the running build, read with deploy:view and canceled
// or restarted with deploy:run on a deploy target of the branch, or through
// integration:manage (asIntegrationManager; strong).
const ciNumber = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const pipelineNumber = ciNumber.describe(
  "The pipeline's number, from list_build_pipelines"
);
const stepId = ciNumber.describe(
  "The step's id, from get_build_pipeline (workflows > steps)"
);

const pipelineReadPermission = {
  variants: [DEPLOY_VIEW, INTEGRATION_MANAGE],
  of: (input: { asIntegrationManager?: boolean }) =>
    input.asIntegrationManager ? INTEGRATION_MANAGE : DEPLOY_VIEW,
};
const pipelineRunPermission = {
  variants: [DEPLOY_RUN, INTEGRATION_MANAGE],
  of: (input: { asIntegrationManager?: boolean }) =>
    input.asIntegrationManager ? INTEGRATION_MANAGE : DEPLOY_RUN,
};
const viaIntegrationManager = (input: { asIntegrationManager?: boolean }) =>
  input.asIntegrationManager === true;

/** What people and commands wrote into a pipeline. */
const PIPELINE_TEXT: AgentOutputFilter = {
  secretLines: [
    "message",
    "errorMessage",
    "error",
    "name",
    "currentStep",
    "url",
  ],
  pii: ["message", "errorMessage", "error", "author"],
};

const pipelines = catalogAction({
  id: "builds.pipelines",
  area: "deploys",
  outputFilter: PIPELINE_TEXT,
  mcpName: "list_build_pipelines",
  mcpTitle: "List a branch's CI pipelines",
  description:
    "The CI pipelines of a service's branch that have not become a registered build (running, pending, failed or stalled), newest first, with their state and link; ciUnavailable is true when the CI server could not be reached. Needs deploy:view in a project with a deploy target of the service on that branch, or integration:manage with asIntegrationManager (any branch; reads under a strong-read grant).",
  input: z.object({ componentKey, branch, asIntegrationManager }),
  permission: pipelineReadPermission,
  strong: viaIntegrationManager,
  risk: "read",
  run: async (scope, input, ctx) =>
    listComponentPipelinesFor(
      scope,
      input.componentKey,
      input.branch,
      writeViaOf(ctx)
    ),
});

const pipeline = catalogAction({
  id: "builds.pipeline",
  area: "deploys",
  outputFilter: PIPELINE_TEXT,
  mcpName: "get_build_pipeline",
  mcpTitle: "Get a CI pipeline",
  description:
    "One CI pipeline of a service's branch with its workflows and steps (use a step's id with get_build_step_log). Needs deploy:view in a project with a deploy target of the service on that branch, or integration:manage with asIntegrationManager (any branch; reads under a strong-read grant).",
  input: z.object({
    componentKey,
    branch,
    number: pipelineNumber,
    asIntegrationManager,
  }),
  permission: pipelineReadPermission,
  strong: viaIntegrationManager,
  risk: "read",
  run: async (scope, input, ctx) =>
    getComponentPipelineFor(
      scope,
      input.componentKey,
      input.branch,
      input.number,
      writeViaOf(ctx)
    ),
});

const stepLog = catalogAction({
  id: "builds.stepLog",
  area: "deploys",
  mcpName: "get_build_step_log",
  mcpTitle: "Get a CI step's log",
  description: `The last ${AGENT_LOG_LINES} lines of a step's log of a CI pipeline (a tail: truncated says whether lines were cut off at the start), with credential lines and personal data hidden. Needs deploy:view in a project with a deploy target of the service on that branch, or integration:manage with asIntegrationManager (any branch; reads under a strong-read grant).`,
  input: z.object({
    componentKey,
    branch,
    number: pipelineNumber,
    stepId,
    asIntegrationManager,
  }),
  permission: pipelineReadPermission,
  strong: viaIntegrationManager,
  risk: "read",
  run: async (scope, input, ctx) => {
    const step = await getComponentPipelineLogFor(
      scope,
      input.componentKey,
      input.branch,
      input.number,
      input.stepId,
      UI_LOG_LINES,
      writeViaOf(ctx)
    );
    // Filtered before the cut to an agent's lines, like a service's log.
    const tail = serviceLogTail(step.lines.join("\n"), AGENT_LOG_LINES);
    return {
      lines: tail.log === "" ? [] : tail.log.split("\n"),
      truncated: step.truncated || tail.truncated,
    };
  },
});

// --- writes ------------------------------------------------------------------------

const generatesPipeline = (input: {
  services: readonly { pipelineMode: string }[];
}) => input.services.some((s) => s.pipelineMode !== "custom");

const register = catalogAction({
  id: "serviceCatalog.register",
  mcpName: "register_services",
  mcpTitle: "Register services",
  description:
    "Register CI repositories as services: each activates its repository in the CI server, gets a notify secret there (never returned), and with a generated pipeline gets Menara's .woodpecker.yaml committed to every branch its build spec builds (a push that builds; failures come back in pipelineFileFailures). A repository with its own pipeline file Menara did not generate is refused for a generated pipeline. For admins and engineers; a generated pipeline needs integration:manage and waits for a strong approval.",
  input: registerServicesSchema,
  permission: {
    variants: [REGISTRANT, INTEGRATION_MANAGE],
    of: (input: { services: readonly { pipelineMode: string }[] }) =>
      generatesPipeline(input) ? INTEGRATION_MANAGE : REGISTRANT,
  },
  strong: generatesPipeline,
  risk: "write",
  params: (input) => ({
    services: input.services
      .map((s) => `${s.componentKey} (${s.pipelineMode})`)
      .join(", "),
  }),
  run: async (scope, input, ctx) =>
    registerServicesFor(scope, input, writeViaOf(ctx)),
});

/** The kinds of the environments a build of the branch deploys to. */
const deployingKinds = (
  reached: { kind: EnvironmentKind | null; deploysBuild: boolean }[]
) => reached.filter((e) => e.deploysBuild).map((e) => e.kind);

/**
 * The environment a build's input names, as the agent environment rule sees
 * it: the named one (it must deploy the service from that branch), with the
 * strictest kind among it and every environment the build deploys to when
 * it lands (auto-deploy, or flagged for the next build).
 */
async function buildEnvironment(
  input: { componentKey: string; branch: string; environmentId?: string },
  scope: AccessScope
): Promise<TargetEnvironment | null> {
  const { environmentId } = input;
  if (!environmentId) return null;
  if (!(await projectRoleIn(scope, { environmentId }))) return null;
  const reached = await environmentsBuiltFrom(input.componentKey, input.branch);
  const named = reached.find((e) => e.environmentId === environmentId);
  if (!named) return null;
  const kind = strictestKind([named.kind, ...deployingKinds(reached)]);
  return { id: environmentId, kind: kind ?? null };
}

const buildInput = z.object({
  componentKey,
  branch,
  environmentId: uuidSchema
    .optional()
    .describe(
      "The environment whose deploy target of the service builds this branch (list_environments); required unless the service has no deploy target yet or you act as an integration manager"
    ),
  asIntegrationManager,
});

const build = defineAction({
  id: "serviceCatalog.build",
  area: "deploys",
  titleKey: "actions.serviceCatalog.build",
  mcpName: "start_service_build",
  mcpTitle: "Start a service build",
  description:
    "Start a CI build of a service's branch. A build deploys to every environment whose target auto-deploys that branch, so the agent environment rule weighs the strictest of them. Needs deploy:run on the environment (environmentId) whose target builds the branch; a service without deploy targets can be built by whoever may register services within an hour of its registration; integration:manage (asIntegrationManager) builds any branch behind a strong approval.",
  input: buildInput,
  permission: {
    variants: [DEPLOY_RUN, REGISTRANT, INTEGRATION_MANAGE],
    of: (input) =>
      input.asIntegrationManager
        ? INTEGRATION_MANAGE
        : input.environmentId
          ? DEPLOY_RUN
          : REGISTRANT,
  },
  strong: (input) => input.asIntegrationManager === true,
  environment: (input) => (input.environmentId ? "agentRule" : "none"),
  environmentOf: (input, scope) => buildEnvironment(input, scope),
  risk: "write",
  summary: (input) => ({
    titleKey: "actions.serviceCatalog.build",
    params: definedParams({
      componentKey: input.componentKey,
      branch: input.branch,
      environmentId: input.environmentId,
    }),
    target: `${input.componentKey} · ${input.branch}`,
  }),
  run: async (scope, input, ctx) => {
    // Without an environment the agent environment rule never saw the
    // build: only a service that deploys nowhere yet (its first build).
    if (
      !input.environmentId &&
      !input.asIntegrationManager &&
      (await componentTargetBranches(input.componentKey)).length > 0
    ) {
      refused("serviceBuildNeedsEnvironment");
    }
    return triggerComponentBuildFor(
      scope,
      input.componentKey,
      input.branch,
      writeViaOf(ctx)
    );
  },
});

/**
 * The project a pipeline write acts in: a project with a deploy target of the
 * service on the branch where the scope may run deploys, else the first
 * project with one (so the permission check refuses it); null when no target
 * builds the branch.
 */
async function pipelineProjectOf(
  input: { componentKey: string; branch: string },
  scope: AccessScope
): Promise<{ projectId: string } | null> {
  const targets = (await componentTargetBranches(input.componentKey)).filter(
    (t) => t.sourceBranch === input.branch
  );
  const runnable = targets.find((t) =>
    can(scope, t.projectId, { deploy: ["run"] })
  );
  const target = runnable ?? targets[0];
  return target ? { projectId: target.projectId } : null;
}

const pipelineWriteInput = z.object({
  componentKey,
  branch,
  number: pipelineNumber,
  asIntegrationManager,
});

const cancelPipeline = catalogAction({
  id: "builds.cancel",
  area: "deploys",
  mcpName: "cancel_build_pipeline",
  mcpTitle: "Cancel a running CI pipeline",
  description:
    "Cancel a pending or running CI pipeline of a service's branch (refused once it finished). Needs deploy:run in a project with a deploy target of the service on that branch, or integration:manage with asIntegrationManager (any branch; behind a strong approval).",
  input: pipelineWriteInput,
  permission: pipelineRunPermission,
  strong: viaIntegrationManager,
  risk: "write",
  projectOf: pipelineProjectOf,
  params: (input) => ({
    componentKey: input.componentKey,
    branch: input.branch,
    number: input.number,
  }),
  run: async (scope, input, ctx) =>
    cancelComponentPipelineFor(
      scope,
      input.componentKey,
      input.branch,
      input.number,
      writeViaOf(ctx)
    ),
});

const restartPipeline = defineAction({
  id: "builds.restart",
  area: "deploys",
  titleKey: "actions.builds.restart",
  mcpName: "restart_build_pipeline",
  mcpTitle: "Restart a finished CI pipeline",
  description:
    "Restart a finished CI pipeline of a service's branch; answers the new pipeline's number (refused while it still runs). A restart builds again, which deploys to every environment whose target auto-deploys the branch, so the agent environment rule weighs the strictest of them (a branch that reaches prod is refused like a deploy there). Needs deploy:run in a project with a deploy target of the service on that branch, or integration:manage with asIntegrationManager (any branch; behind a strong approval).",
  input: pipelineWriteInput,
  permission: pipelineRunPermission,
  strong: viaIntegrationManager,
  environment: (input) => (input.asIntegrationManager ? "none" : "agentRule"),
  // The strictest kind among the environments the new build deploys to; a
  // branch that deploys nowhere reaches nothing, so it counts as the least
  // strict kind (dev). The permission is checked through projectOf.
  environmentOf: async (input) => ({
    id: null,
    kind:
      strictestKind(
        deployingKinds(
          await environmentsBuiltFrom(input.componentKey, input.branch)
        )
      ) ?? "dev",
  }),
  risk: "write",
  projectOf: pipelineProjectOf,
  summary: (input) => ({
    titleKey: "actions.builds.restart",
    params: definedParams({
      componentKey: input.componentKey,
      branch: input.branch,
      number: input.number,
    }),
    target: `${input.componentKey} · ${input.branch}`,
  }),
  run: async (scope, input, ctx) =>
    restartComponentPipelineFor(
      scope,
      input.componentKey,
      input.branch,
      input.number,
      writeViaOf(ctx)
    ),
});

const commitPipelineFile = catalogAction({
  id: "serviceCatalog.commitPipelineFile",
  mcpName: "commit_service_pipeline_file",
  mcpTitle: "Commit a service's pipeline file again",
  description:
    "Commit Menara's generated .woodpecker.yaml of a service again, to every branch its build spec builds or to one branch. It overwrites the repository's file (cannot be undone) and the push builds, which may deploy. Needs integration:manage (admins); waits for a strong approval.",
  input: z.object({
    componentKey,
    branch: branch
      .optional()
      .describe("One branch the build spec builds; leave out for all"),
  }),
  permission: INTEGRATION_MANAGE,
  strong: true,
  risk: "destructive",
  params: (input) => ({
    componentKey: input.componentKey,
    branch: input.branch,
  }),
  run: async (scope, input, ctx) =>
    retryPipelineFileCommitFor(
      scope,
      input.componentKey,
      input.branch,
      writeViaOf(ctx)
    ),
});

const rotateSecret = catalogAction({
  id: "serviceCatalog.rotateSecret",
  mcpName: "rotate_service_notify_secret",
  mcpTitle: "Rotate a service's notify secret",
  description:
    "Replace a service's notify secret (what its builds sign their notifications to Menara with) in the CI server and in Menara. The old secret stops working (cannot be undone); the new one is never returned. Needs integration:manage (admins); waits for a strong approval.",
  input: z.object({ componentKey }),
  permission: INTEGRATION_MANAGE,
  strong: true,
  risk: "destructive",
  params: (input) => ({ componentKey: input.componentKey }),
  run: async (scope, input, ctx) => {
    await rotateNotifySecretFor(scope, input.componentKey, writeViaOf(ctx));
    return { rotated: true };
  },
});

export const SERVICE_CATALOG_ACTIONS: readonly AnyActionDefinition[] = [
  list,
  overview,
  get,
  pipelinePreview,
  activeBuild,
  pipelines,
  pipeline,
  stepLog,
  register,
  build,
  cancelPipeline,
  restartPipeline,
  commitPipelineFile,
  rotateSecret,
];
