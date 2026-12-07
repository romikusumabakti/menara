import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionContext,
  ActionPermission,
  ActionRisk,
  AgentOutputFilter,
} from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import { redactSecretLines } from "@/lib/assistant/secret-filter";
import {
  type DeployTarget,
  deployTargetKindEnum,
  type Release,
} from "@/lib/db/schema";
import { LOCK_REASON_MAX } from "@/lib/deploy/lock";
import {
  branchSchema,
  componentKeySchema,
  deployDirSchema,
  healthTimeoutSchema,
  healthUrlSchema,
  jarNameSchema,
  preStartCommandSchema,
  servicesSchema,
  systemdUnitSchema,
  tagVariableSchema,
} from "@/lib/deploy/validation";
import {
  AGENT_ENVIRONMENT_RULE,
  resolveProject,
  unknownName,
} from "@/lib/mcp/tool-kit";
import {
  environmentTarget,
  lockDeploysCore,
  lockDeploysSpec,
  type OperationEnvironment,
  queued,
  unlockDeploysCore,
  unlockDeploysSpec,
} from "@/lib/mcp/tools/operations";
import {
  deployCore,
  deploySpec,
  resolveDeployEnvironment,
  rollbackCore,
  rollbackSpec,
} from "@/lib/mcp/write-tools";
import { uuidSchema } from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import {
  forceUnlockEnvironmentFor,
  getDeployLockStateFor,
} from "@/server/services/deploy-locks";
import {
  createDeployTargetFor,
  createTargetSchema,
  deleteDeployTargetFor,
  deployTargetOfComponentFor,
  environmentServersFor,
  listConfigComponentKeysFor,
  listDeployTargetsFor,
  loggableHealthUrl,
  type SavedDeployTarget,
  updateDeployTargetFor,
  updateTargetSchema,
} from "@/server/services/deploys";
import {
  getImportOptionsFor,
  IMPORTABLE_REPOS_LIMIT,
  importRepositoryFor,
  listImportableReposFor,
} from "@/server/services/deploys-import";
import {
  createReleaseFor,
  deleteReleaseFor,
  listReleaseConfigEnvironmentsFor,
  listReleasesFor,
  releaseDownloadFor,
  releaseProjectId,
  releaseVersionSchema,
  updateReleaseNotesFor,
} from "@/server/services/releases";
import {
  byProjectAndSlug,
  environmentOfCall,
  operationAction,
} from "./operation";
import {
  definedParams,
  environmentKindOf,
  refusingCoded,
  viewerRef,
  writeViaOf,
} from "./shared";

// Deploys as actions: deploys, rollbacks and deploy locks (the tools agents
// had), deploy targets, the force-unlock, releases and the repository
// import, on the cores the Deploys and Releases pages call (the
// `…For(scope)` variants: same permission and activity row, plus the
// agent's via). A target names its environment as project + environment and
// itself by its component (one per environment). The approval rule asks
// before a target delete (irreversible) and before every force-unlock (the
// UI asks for a strong sign-in); the agent environment rule guards what
// changes an environment. Releases and imports change the project (a
// release copies a tested artifact, an import adds a service), so no
// environment rule applies to them; releases expose metadata, never a file.

type Where = { project: string; environment: string };

const target = (where: Where, component?: string) =>
  component
    ? `${where.project}/${where.environment} · ${component}`
    : `${where.project}/${where.environment}`;

const statement = (
  perms: Extract<ActionPermission, { project: unknown }>["project"]
): ActionPermission => ({ project: perms });

type EnvSpec<I extends z.ZodType<Where>, O> = {
  id: `${string}.${string}`;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  permission: ActionPermission;
  risk: ActionRisk;
  strong?: boolean;
  idempotent?: boolean;
  outputFilter?: AgentOutputFilter;
  /** The component the call is about (named in the summary's target). */
  component?: (input: z.infer<I>) => string;
  /** Display params besides project, environment and component. */
  params?: (input: z.infer<I>) => Record<string, string | number | undefined>;
  run(
    scope: AccessScope,
    env: OperationEnvironment,
    input: z.infer<I>,
    via: WriteVia | undefined
  ): Promise<O>;
};

/** An action on an environment's deploys, under the agent environment rule. */
function environmentAction<I extends z.ZodType<Where>, O>(
  spec: EnvSpec<I, O>
): AnyActionDefinition {
  type In = z.infer<I>;
  return defineAction({
    id: spec.id,
    area: "deploys",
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
    ...(spec.outputFilter && { outputFilter: spec.outputFilter }),
    environmentOf: async (input: In, scope: AccessScope) => {
      const env = await refusingCoded(() => byProjectAndSlug(scope, input));
      return { id: env.id, kind: await environmentKindOf(env.id) };
    },
    summary: (input: In) => {
      const component = spec.component?.(input);
      return {
        titleKey: `actions.${spec.id}`,
        params: definedParams({
          project: input.project,
          environment: input.environment,
          component,
          ...spec.params?.(input),
        }),
        target: target(input, component),
        environment: input.environment,
      };
    },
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

// --- inputs -------------------------------------------------------------------

const where = z.object(environmentTarget);
const component = componentKeySchema.describe(
  "The service the target deploys (its component key), as list_deploy_targets names it"
);
const ofTarget = z.object({ ...environmentTarget, component });
const server = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe(
    "The server to deploy to, by name or id: one the environment's services run on (list_deploy_targets lists them)"
  );

/** The settings a create and an update share (an update may clear some). */
const settings = {
  autoDeploy: z
    .boolean()
    .optional()
    .describe("Deploy every new build of the branch at once (default false)"),
  deployDir: deployDirSchema.describe(
    "Absolute directory on the server; a static target's web root"
  ),
  healthTimeoutSeconds: healthTimeoutSchema
    .optional()
    .describe("Seconds the deploy waits for the service to be healthy"),
  services: servicesSchema
    .optional()
    .describe("compose only: the compose services the deploy starts"),
  tagVariable: tagVariableSchema
    .optional()
    .describe(
      "compose only: the .env variable the deploy sets to the tag (default IMAGE_TAG)"
    ),
  backupBeforeDeploy: z
    .boolean()
    .optional()
    .describe("compose only: back up the database before each deploy"),
  jarName: jarNameSchema.optional().describe("jar only: the jar's file name"),
  systemdUnit: systemdUnitSchema
    .optional()
    .describe("jar only: the systemd unit that runs the jar"),
};

const createInput = z.object({
  ...environmentTarget,
  component: componentKeySchema.describe(
    "The service to deploy (a registered service; import_repository adds one from a CI repository)"
  ),
  server,
  kind: z
    .enum(deployTargetKindEnum.enumValues)
    .optional()
    .describe(
      "compose (default: a container service), jar or static: the service's build decides"
    ),
  sourceBranch: branchSchema.describe("The branch whose builds it deploys"),
  ...settings,
  preStartCommand: preStartCommandSchema
    .optional()
    .describe("compose only: a command run before the services start"),
  healthUrl: healthUrlSchema
    .optional()
    .describe("compose or jar: the URL that answers once it is healthy"),
});

const updateInput = z.object({
  ...environmentTarget,
  component,
  server: server.optional(),
  sourceBranch: branchSchema.optional().describe("The branch it deploys"),
  ...settings,
  deployDir: settings.deployDir.optional(),
  preStartCommand: preStartCommandSchema
    .nullable()
    .optional()
    .describe("compose only: the pre-start command; null removes it"),
  healthUrl: healthUrlSchema
    .nullable()
    .optional()
    .describe("compose or jar: the health URL; null removes it"),
});

/** The target's own fields an update names (never the target's address). */
const UPDATE_FIELDS = [
  "server",
  "sourceBranch",
  "autoDeploy",
  "deployDir",
  "services",
  "tagVariable",
  "preStartCommand",
  "jarName",
  "systemdUnit",
  "healthUrl",
  "healthTimeoutSeconds",
  "backupBeforeDeploy",
] as const satisfies readonly (keyof z.infer<typeof updateInput>)[];

const changedFields = (input: z.infer<typeof updateInput>) =>
  UPDATE_FIELDS.filter((field) => input[field] !== undefined);

/** Only the fields given: the target schemas are strict per kind. */
function given<T extends Record<string, unknown>>(fields: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined)
  ) as Partial<T>;
}

/** A target schema's refusal of the agent's fields, coded. */
function parsedOrRefused<T extends z.ZodType>(
  schema: T,
  value: unknown
): z.output<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const message = issue
    ? `${issue.path.join(".") || "input"}: ${issue.message}`
    : "Invalid input";
  throw new CodedHTTPException(400, "invalidInput", message, { message });
}

const sameName = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** The environment's server the input names (by id, else by name). */
async function serverIdOf(
  scope: AccessScope,
  environmentId: string,
  wanted: string
): Promise<string> {
  const servers = await environmentServersFor(scope, environmentId);
  const found =
    servers.find((s) => s.id === wanted) ??
    servers.find((s) => sameName(s.name, wanted));
  if (found) return found.id;
  throw unknownName(
    "unknownServer",
    "server of this environment",
    wanted,
    servers.map((s) => s.name)
  );
}

/** At most this many recent deployments per target in a listing. */
const LISTED_DEPLOYMENTS = 5;

/**
 * A target's settings as an agent reads them: its server by name, the
 * pre-start command for the secret-line filter (TARGET_OUTPUT_FILTER), the
 * health URL as origin and path only (userinfo, query and fragment can carry
 * tokens), never the row's ids or timestamps.
 */
function targetSettings(t: DeployTarget, serverName: Map<string, string>) {
  return {
    component: t.componentKey,
    kind: t.kind,
    server: serverName.get(t.serverId) ?? t.serverId,
    sourceBranch: t.sourceBranch,
    autoDeploy: t.autoDeploy,
    deployDir: t.deployDir,
    services: t.services,
    tagVariable: t.tagVariable,
    preStartCommand: t.preStartCommand,
    jarName: t.jarName,
    systemdUnit: t.systemdUnit,
    healthUrl: loggableHealthUrl(t.healthUrl) ?? null,
    healthTimeoutSeconds: t.healthTimeoutSeconds,
    backupBeforeDeploy: t.backupBeforeDeploy,
  };
}

const TARGET_OUTPUT_FILTER: AgentOutputFilter = {
  secretLines: ["preStartCommand"],
};

const serverNames = async (scope: AccessScope, environmentId: string) =>
  new Map(
    (await environmentServersFor(scope, environmentId)).map((s) => [
      s.id,
      s.name,
    ])
  );

/** A saved target (create, update) as the agent gets it back. */
async function savedTarget(
  scope: AccessScope,
  saved: SavedDeployTarget
): Promise<Record<string, unknown>> {
  return {
    ...targetSettings(saved, await serverNames(scope, saved.environmentId)),
    pipelineFileFailures: saved.pipelineFileFailures,
  };
}

async function listTargets(scope: AccessScope, environmentId: string) {
  const [servers, targets] = await Promise.all([
    environmentServersFor(scope, environmentId),
    listDeployTargetsFor(scope, environmentId),
  ]);
  const serverName = new Map(servers.map((s) => [s.id, s.name]));
  return {
    servers,
    targets: targets.map((t) => ({
      ...targetSettings(t, serverName),
      repository: t.repoFullName,
      currentTag: t.currentTag,
      currentStatus: t.currentStatus,
      previousTag: t.previousTag,
      recentDeployments: t.recentDeployments
        .slice(0, LISTED_DEPLOYMENTS)
        .map((d) => ({
          id: d.id,
          tag: d.tag,
          status: d.status,
          trigger: d.trigger,
          createdAt: d.createdAt,
        })),
    })),
  };
}

const configure = statement({ deploy: ["configure"] });

const TARGET_ACTIONS: AnyActionDefinition[] = [
  environmentAction({
    id: "deployTargets.list",
    mcpName: "list_deploy_targets",
    mcpTitle: "List deploy targets",
    description:
      "List an environment's deploy targets (one per service): kind, server, repository, branch, auto-deploy, directory and the other settings, the tag running now and the previous one, and the recent deployments (their ids name a release's source in create_release). Also the servers the environment's services run on (where a target may deploy). Health URLs show origin and path only.",
    input: where,
    permission: statement({ deploy: ["view"] }),
    risk: "read",
    idempotent: true,
    outputFilter: TARGET_OUTPUT_FILTER,
    run: (scope, env) => listTargets(scope, env.id),
  }),
  environmentAction({
    id: "deployTargets.configComponents",
    mcpName: "list_config_components",
    mcpTitle: "List config-only components",
    description:
      "The services a config-only environment (a client's, deployed by someone else) holds runtime config for; empty for any other environment.",
    input: where,
    permission: statement({ deploy: ["view"] }),
    risk: "read",
    idempotent: true,
    run: async (scope, env) => ({
      components: await listConfigComponentKeysFor(scope, env.id),
    }),
  }),
  environmentAction({
    id: "deploys.lockState",
    mcpName: "get_deploy_lock",
    mcpTitle: "Get deploy lock",
    description:
      "An environment's deploy lock: whether deploys are locked, by whom, why and until when, and how many builds wait for the unlock.",
    input: where,
    permission: statement({ deploy: ["view"] }),
    risk: "read",
    idempotent: true,
    outputFilter: { secretLines: ["reason"] },
    run: async (scope, env) => {
      const { lock, heldCount } = await getDeployLockStateFor(scope, env.id);
      return {
        locked: lock !== null,
        lockedBy: lock?.lockedBy?.name ?? null,
        reason: lock?.reason ?? null,
        expiresAt: lock?.expiresAt ?? null,
        heldCount,
      };
    },
  }),
  environmentAction({
    id: "deployTargets.create",
    mcpName: "create_deploy_target",
    mcpTitle: "Create deploy target",
    description: `Add a deploy target to an environment: which service deploys, to which of its servers and directory, from which branch. A compose target needs services; a jar target jarName and systemdUnit. When Menara generates the service's pipeline, the branch gets it (pipelineFileFailures lists commits that failed). ${AGENT_ENVIRONMENT_RULE}`,
    input: createInput,
    permission: configure,
    risk: "write",
    outputFilter: TARGET_OUTPUT_FILTER,
    component: (input) => input.component,
    params: (input) => ({
      kind: input.kind ?? "compose",
      server: input.server,
      branch: input.sourceBranch,
    }),
    run: async (scope, env, input, via) => {
      const { project, environment, component, server, ...fields } = input;
      const parsed = parsedOrRefused(
        createTargetSchema,
        given({
          ...fields,
          environmentId: env.id,
          componentKey: component,
          serverId: await serverIdOf(scope, env.id, server),
        })
      );
      return savedTarget(
        scope,
        await createDeployTargetFor(scope, parsed, via)
      );
    },
  }),
  environmentAction({
    id: "deployTargets.update",
    mcpName: "update_deploy_target",
    mcpTitle: "Update deploy target",
    description: `Change settings of an environment's deploy target, named by its service; only the fields given change (the kind and service never do). Turning auto-deploy off or changing the branch drops builds held by a deploy lock. ${AGENT_ENVIRONMENT_RULE}`,
    input: updateInput,
    permission: configure,
    risk: "write",
    idempotent: true,
    outputFilter: TARGET_OUTPUT_FILTER,
    component: (input) => input.component,
    params: (input) => ({ fields: changedFields(input).join(", ") }),
    run: async (scope, env, input, via) => {
      const {
        project,
        environment,
        component: key,
        server: serverName,
        ...fields
      } = input;
      const existing = await deployTargetOfComponentFor(scope, env.id, key);
      const changes = parsedOrRefused(
        updateTargetSchema,
        given({
          ...fields,
          serverId:
            serverName === undefined
              ? undefined
              : await serverIdOf(scope, env.id, serverName),
        })
      );
      return savedTarget(
        scope,
        await updateDeployTargetFor(scope, existing.id, changes, via)
      );
    },
  }),
  environmentAction({
    id: "deployTargets.delete",
    mcpName: "delete_deploy_target",
    mcpTitle: "Delete deploy target",
    description: `Remove an environment's deploy target, named by its service, with its deploy history; what runs on the server stays. It waits for the person's approval (it cannot be undone). ${AGENT_ENVIRONMENT_RULE}`,
    input: ofTarget,
    permission: configure,
    risk: "destructive",
    idempotent: true,
    component: (input) => input.component,
    run: async (scope, env, input, via) => {
      const existing = await deployTargetOfComponentFor(
        scope,
        env.id,
        input.component
      );
      await deleteDeployTargetFor(scope, existing.id, via);
      return { deleted: true };
    },
  }),
  environmentAction({
    id: "deploys.forceUnlock",
    mcpName: "force_unlock_deploys",
    mcpTitle: "Force-unlock deploys",
    description: `Remove someone else's deploy lock of an environment (org admins); the newest held build of each target is queued. The reason goes to the activity log. It waits for the person's approval, given with a strong sign-in. ${AGENT_ENVIRONMENT_RULE}`,
    input: z.object({
      ...environmentTarget,
      reason: z
        .string()
        .trim()
        .min(1)
        .max(LOCK_REASON_MAX)
        .describe("Why the lock is removed (activity log)"),
    }),
    permission: { org: { integration: ["manage"] } },
    risk: "write",
    strong: true,
    // The reason is free text: what the approval shows passes the filter.
    params: (input) => ({ reason: redactSecretLines(input.reason).text }),
    run: (scope, env, input, via) =>
      forceUnlockEnvironmentFor(scope, env.id, { reason: input.reason }, via),
  }),
];

// --- releases and the repository import ----------------------------------------

const releaseInput = z.object({
  ...environmentTarget,
  deploymentId: uuidSchema.describe(
    "The successful jar or static deployment of this environment to keep (list_deploy_targets lists deployment ids)"
  ),
  version: releaseVersionSchema.describe(
    "The release's version, unique per service"
  ),
  notes: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .describe("Release notes (at most 2000 characters)"),
  configEnvironment: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .optional()
    .describe(
      "Slug of the project environment whose runtime config the release carries (a static service with a config file); default this one"
    ),
});

const importInput = z.object({
  ...environmentTarget,
  connection: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "The CI connection, by name or id; optional when only one is offered"
    ),
  repository: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe("The repository, by its full name (workspace/repo) or forge id"),
  component: componentKeySchema
    .optional()
    .describe(
      "Which service, when the repository already builds several (componentChoiceRequired lists them)"
    ),
});

/** A release as an agent reads it: metadata, never its storage key. */
function releaseView(r: Release & { createdByName?: string | null }) {
  return {
    id: r.id,
    version: r.version,
    component: r.componentKey,
    environment: r.environmentName,
    deploymentId: r.deploymentId,
    branch: r.branch,
    tag: r.tag,
    commitSha: r.commitSha,
    status: r.status,
    error: r.error,
    fileName: r.fileName,
    sizeBytes: r.sizeBytes,
    sha256: r.sha256,
    configEnvironment: r.configEnvironmentName,
    notes: r.notes,
    ...(r.createdByName !== undefined && { createdBy: r.createdByName }),
    createdAt: r.createdAt,
  };
}

const RELEASE_FILTER: AgentOutputFilter = { secretLines: ["notes", "error"] };

const releaseId = uuidSchema.describe("The release's id, as list_releases");

/** A release-addressed action's project (null: no such release). */
const releaseProject = async (input: { releaseId: string }) => {
  const projectId = await releaseProjectId(input.releaseId);
  return projectId ? { projectId } : null;
};

const RELEASE_ACTIONS: AnyActionDefinition[] = [
  defineAction({
    id: "releases.list",
    area: "deploys",
    titleKey: "actions.releases.list",
    mcpName: "list_releases",
    mcpTitle: "List releases",
    description:
      "List a project's releases (tested jar or static builds kept for clients), newest first: version, service, the environment and deployment it came from, branch, tag, commit, status (preparing, ready, failed), file name, size, SHA-256, notes and who made it; and the bytes they store. Metadata only: get_release_download gives a release's download link.",
    input: z.object({
      project: environmentTarget.project,
    }),
    permission: statement({ deploy: ["view"] }),
    strong: false,
    environment: "none",
    risk: "read",
    idempotent: true,
    outputFilter: RELEASE_FILTER,
    projectOf: async (input, scope) =>
      refusingCoded(async () => ({
        projectId: (await resolveProject(viewerRef(scope), input.project)).id,
      })),
    summary: (input) => ({
      titleKey: "actions.releases.list",
      params: { project: input.project },
    }),
    run: (scope, input) =>
      refusingCoded(async () => {
        const project = await resolveProject(viewerRef(scope), input.project);
        const { releases, totalBytes } = await listReleasesFor(
          scope,
          project.id
        );
        return { totalBytes, releases: releases.map(releaseView) };
      }),
  }),
  defineAction({
    id: "releases.create",
    area: "deploys",
    titleKey: "actions.releases.create",
    mcpName: "create_release",
    mcpTitle: "Create release",
    description:
      "Keep a successful jar or static deployment of an environment as a release under a version: Menara copies its file into storage (the run prepares it; the release is ready when it succeeds). Returns the release id and the run to follow with get_run.",
    input: releaseInput,
    permission: statement({ release: ["create"] }),
    strong: false,
    environment: "none",
    risk: "write",
    projectOf: async (input, scope) =>
      refusingCoded(async () => ({
        environmentId: (await byProjectAndSlug(scope, input)).id,
      })),
    summary: (input) => ({
      titleKey: "actions.releases.create",
      params: definedParams({
        project: input.project,
        environment: input.environment,
        deploymentId: input.deploymentId,
        version: input.version,
        configEnvironment: input.configEnvironment,
      }),
      target: target(input),
      environment: input.environment,
    }),
    run: (scope, input, ctx) =>
      refusingCoded(async () => {
        const env = await byProjectAndSlug(scope, input);
        const config = input.configEnvironment
          ? await byProjectAndSlug(scope, {
              project: input.project,
              environment: input.configEnvironment,
            })
          : undefined;
        const created = await createReleaseFor(
          scope,
          env.id,
          {
            deploymentId: input.deploymentId,
            version: input.version,
            ...(input.notes !== undefined && { notes: input.notes }),
            ...(config && { configEnvironmentId: config.id }),
          },
          writeViaOf(ctx)
        );
        return { releaseId: created.releaseId, ...queued(env, created.runId) };
      }),
  }),
  defineAction({
    id: "releases.downloadMetadata",
    area: "deploys",
    titleKey: "actions.releases.downloadMetadata",
    mcpName: "get_release_download",
    mcpTitle: "Get release download",
    description:
      "A release's download details: file name, size, SHA-256, whether it is ready, and the link the person downloads it from in a signed-in browser. Agents never receive the file itself.",
    input: z.object({ releaseId }),
    permission: statement({ release: ["download"] }),
    strong: false,
    environment: "none",
    risk: "read",
    idempotent: true,
    projectOf: releaseProject,
    summary: (input) => ({
      titleKey: "actions.releases.downloadMetadata",
      params: { releaseId: input.releaseId },
    }),
    run: (scope, input) => releaseDownloadFor(scope, input.releaseId),
  }),
  defineAction({
    id: "releases.configEnvironments",
    area: "deploys",
    titleKey: "actions.releases.configEnvironments",
    mcpName: "list_release_config_environments",
    mcpTitle: "List release config environments",
    description:
      "For a deployment about to become a release (create_release): the service's runtime config file, and the project environments whose config the release may carry (configEnvironment), each with the required variables it still misses. No config file: nothing to choose.",
    input: z.object({
      ...environmentTarget,
      deploymentId: uuidSchema.describe(
        "The deployment, as list_deploy_targets lists it"
      ),
    }),
    permission: statement({ release: ["create"] }),
    strong: false,
    environment: "none",
    risk: "read",
    idempotent: true,
    projectOf: async (input, scope) =>
      refusingCoded(async () => ({
        environmentId: (await byProjectAndSlug(scope, input)).id,
      })),
    summary: (input) => ({
      titleKey: "actions.releases.configEnvironments",
      params: {
        project: input.project,
        environment: input.environment,
        deploymentId: input.deploymentId,
      },
      target: target(input),
      environment: input.environment,
    }),
    run: (scope, input) =>
      refusingCoded(async () => {
        const env = await byProjectAndSlug(scope, input);
        const { configFile, environments } =
          await listReleaseConfigEnvironmentsFor(
            scope,
            env.id,
            input.deploymentId
          );
        return {
          configFile,
          environments: environments.map(({ slug, name, missing }) => ({
            environment: slug,
            name,
            missing,
          })),
        };
      }),
  }),
  defineAction({
    id: "releases.updateNotes",
    area: "deploys",
    titleKey: "actions.releases.updateNotes",
    mcpName: "update_release_notes",
    mcpTitle: "Update release notes",
    description:
      "Replace a release's notes (the only field of a release that changes); null or blank removes them.",
    input: z.object({
      releaseId,
      notes: z
        .string()
        .max(2000)
        .nullable()
        .describe("The new notes (at most 2000 characters); null removes them"),
    }),
    permission: statement({ release: ["create"] }),
    strong: false,
    environment: "none",
    risk: "write",
    idempotent: true,
    outputFilter: RELEASE_FILTER,
    projectOf: releaseProject,
    // The notes are free text: the summary names the release only.
    summary: (input) => ({
      titleKey: "actions.releases.updateNotes",
      params: { releaseId: input.releaseId },
    }),
    run: async (scope, input, ctx) =>
      releaseView(
        await updateReleaseNotesFor(
          scope,
          input.releaseId,
          input.notes,
          writeViaOf(ctx)
        )
      ),
  }),
  defineAction({
    id: "releases.delete",
    area: "deploys",
    titleKey: "actions.releases.delete",
    mcpName: "delete_release",
    mcpTitle: "Delete release",
    description:
      "Delete a release and its stored file (org admins). It waits for the person's approval, given with a strong sign-in (it cannot be undone).",
    input: z.object({ releaseId }),
    permission: { org: { server: ["manage"] } },
    strong: true,
    environment: "none",
    risk: "destructive",
    idempotent: true,
    summary: (input) => ({
      titleKey: "actions.releases.delete",
      params: { releaseId: input.releaseId },
    }),
    run: async (scope, input, ctx) => {
      await deleteReleaseFor(scope, input.releaseId, writeViaOf(ctx));
      return { deleted: true };
    },
  }),
  defineAction({
    id: "repositories.importOptions",
    area: "deploys",
    titleKey: "actions.repositories.importOptions",
    mcpName: "list_importable_repositories",
    mcpTitle: "List importable repositories",
    description: `Whether the user may import a repository for an environment's project (import_repository), and if so the CI connections and their repositories (full name, default branch, the service already building it), at most ${IMPORTABLE_REPOS_LIMIT} per connection (more: how many were left out).`,
    input: z.object({
      ...environmentTarget,
      connection: importInput.shape.connection,
    }),
    permission: statement({ deploy: ["view"] }),
    strong: false,
    environment: "none",
    risk: "read",
    idempotent: true,
    projectOf: async (input, scope) =>
      refusingCoded(async () => ({
        environmentId: (await byProjectAndSlug(scope, input)).id,
      })),
    summary: (input) => ({
      titleKey: "actions.repositories.importOptions",
      params: definedParams({
        project: input.project,
        environment: input.environment,
        connection: input.connection,
      }),
      target: target(input),
      environment: input.environment,
    }),
    run: (scope, input) =>
      refusingCoded(async () => {
        const env = await byProjectAndSlug(scope, input);
        const { canImport } = await getImportOptionsFor(scope, env.id);
        if (!canImport) return { canImport, connections: [] };
        return {
          canImport,
          connections: await listImportableReposFor(
            scope,
            env.id,
            input.connection
          ),
        };
      }),
  }),
  defineAction({
    id: "repositories.import",
    area: "deploys",
    titleKey: "actions.repositories.import",
    mcpName: "import_repository",
    mcpTitle: "Import repository",
    description:
      "Make a CI repository's service one of the project's services, so a deploy target can deploy it (create_deploy_target). A repository Menara already builds gives its service; another is registered with Menara's generated pipeline (a repository with its own pipeline file is refused: an admin registers it). Returns the service key, the branch and kind to use for the target, and whether it was registered.",
    input: importInput,
    permission: statement({ deploy: ["configure"] }),
    strong: false,
    environment: "none",
    risk: "write",
    projectOf: async (input, scope) =>
      refusingCoded(async () => ({
        environmentId: (await byProjectAndSlug(scope, input)).id,
      })),
    summary: (input) => ({
      titleKey: "actions.repositories.import",
      params: definedParams({
        project: input.project,
        environment: input.environment,
        repository: input.repository,
        connection: input.connection,
        component: input.component,
      }),
      target: target(input),
      environment: input.environment,
    }),
    run: (scope, input, ctx) =>
      refusingCoded(async () => {
        const env = await byProjectAndSlug(scope, input);
        return importRepositoryFor(
          scope,
          env.id,
          {
            repository: input.repository,
            ...(input.connection !== undefined && {
              connection: input.connection,
            }),
            ...(input.component !== undefined && {
              componentKey: input.component,
            }),
          },
          writeViaOf(ctx)
        );
      }),
  }),
];

// --- the tools agents had before this area (names and inputs kept) ----------

/** A deploy or rollback's environment, in the operation shape. */
async function deployEnvironment(
  scope: Parameters<typeof viewerRef>[0],
  input: { projectKey: string; environmentSlug: string }
) {
  const env = await resolveDeployEnvironment(viewerRef(scope), input);
  // The slug as given: a deploy core reads only the id.
  return { id: env.id, project: env.project.key, slug: input.environmentSlug };
}

const deployWhere = (input: {
  projectKey: string;
  environmentSlug: string;
}) => ({
  project: input.projectKey,
  environment: input.environmentSlug,
});

const operationWhere = (input: { project: string; environment: string }) => ({
  project: input.project,
  environment: input.environment,
});

export const DEPLOY_ACTIONS: AnyActionDefinition[] = [
  operationAction({
    id: "deploy.run",
    area: "deploys",
    spec: deploySpec,
    resolve: deployEnvironment,
    core: (scope, env, input, via) =>
      deployCore(viewerRef(scope), env, input, via),
    where: deployWhere,
    params: (input) => ({ component: input.component, tag: input.tag }),
  }),
  operationAction({
    id: "deploy.rollback",
    area: "deploys",
    spec: rollbackSpec,
    resolve: deployEnvironment,
    core: (scope, env, input, via) =>
      rollbackCore(viewerRef(scope), env, input, via),
    where: deployWhere,
    params: (input) => ({ component: input.component }),
  }),
  operationAction({
    id: "deploys.lock",
    area: "deploys",
    spec: lockDeploysSpec,
    resolve: byProjectAndSlug,
    core: lockDeploysCore,
    where: operationWhere,
    params: (input) => ({ expiresAt: input.expiresAt }),
  }),
  operationAction({
    id: "deploys.unlock",
    area: "deploys",
    spec: unlockDeploysSpec,
    resolve: byProjectAndSlug,
    core: unlockDeploysCore,
    where: operationWhere,
    params: () => ({}),
  }),
  ...TARGET_ACTIONS,
  ...RELEASE_ACTIONS,
];
