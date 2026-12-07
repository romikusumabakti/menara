import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  type AccessScope,
  accessScopeFromSession,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { getComponent } from "@/lib/apps";
import { type DbTransaction, db } from "@/lib/db";
import {
  type DeployTarget,
  type DeployTargetKind,
  deployTargetKindEnum,
  type NewDeployTarget,
} from "@/lib/db/schema";
import { TAG_VARIABLE_IS_VARIABLE_MESSAGE } from "@/lib/deploy/errors";
import {
  type DeploymentEntry,
  deleteTarget,
  environmentUsesServer,
  findBuild,
  getDeploymentEntry,
  getEnvironmentForLock,
  getTagState,
  getTarget,
  getTargetForComponent,
  listEnvironmentServers,
  listTargetDirsOnMachine,
  listTargetsForEnvironment,
  supersedeHeldDeployments,
  type TargetState,
  upsertTarget,
} from "@/lib/deploy/repository";
import { staticRootConflict } from "@/lib/deploy/target-dirs";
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
import { listConfigComponentKeys } from "@/lib/environments/config-environment";
import { isUniqueViolation } from "@/lib/people/names";
import { recordTargetSourceIn } from "@/lib/project-sources";
import { getService } from "@/lib/service-catalog";
import { tearingDownIn } from "@/lib/teardown/guard";
import { uuidSchema } from "@/lib/validation";
import { getVariable } from "@/lib/variables/repository";
import { CodedHTTPException, notFound } from "@/server/errors";
import {
  ensureComponentBranchFor,
  type PipelineFileFailure,
} from "@/server/services/apps";
import {
  type DatabaseActor as Actor,
  scopeActor,
  sessionActor,
} from "@/server/services/database-actor";
import { assertNotDeployLocked } from "@/server/services/deploy-locks";
import {
  type RequestedDeployment,
  requestDeployment,
} from "@/server/services/deployments";
import { teardownRunningError } from "@/server/services/teardown-runs";

const fail = (status: 404 | 409 | 503, message: string): never => {
  throw new HTTPException(status, { message });
};

// The refusals the setup wizard also reports, by code (server/errors).
export const TARGET_ERRORS = {
  componentNotFound: [404, "Component not found"],
  tagVariableIsVariable: [409, TAG_VARIABLE_IS_VARIABLE_MESSAGE],
  targetDuplicate: [
    409,
    "This component already has a target in the environment",
  ],
  // A container component deploys as compose; an artifact one as its kind.
  targetKindMismatch: [
    409,
    "The target kind does not match the component's build",
  ],
  // A static deploy swaps its whole web root (lib/deploy/target-dirs).
  staticRootContainsTarget: [
    400,
    "A static web root may not be or contain another target's deploy dir on the server",
  ],
  targetInsideStaticRoot: [
    400,
    "A deploy dir may not be or lie inside a static web root on the server",
  ],
} as const satisfies Record<string, readonly [400 | 404 | 409, string]>;

export function targetError(
  code: keyof typeof TARGET_ERRORS
): CodedHTTPException {
  const [status, message] = TARGET_ERRORS[code];
  return new CodedHTTPException(status, code, message);
}

function failTarget(code: keyof typeof TARGET_ERRORS): never {
  throw targetError(code);
}

// The refusals of a change to an existing target (never a setup issue).
const targetNotFound = (params?: Record<string, string>) =>
  new CodedHTTPException(404, "targetNotFound", "Target not found", params);

const commonTargetFields = {
  environmentId: uuidSchema,
  componentKey: componentKeySchema,
  serverId: uuidSchema,
  sourceBranch: branchSchema,
  autoDeploy: z.boolean().default(false),
  deployDir: deployDirSchema,
  healthTimeoutSeconds: healthTimeoutSchema.default(180),
};

export const composeTargetSchema = z.object({
  ...commonTargetFields,
  kind: z.literal("compose").default("compose"),
  services: servicesSchema,
  tagVariable: tagVariableSchema.default("IMAGE_TAG"),
  preStartCommand: preStartCommandSchema.nullish(),
  healthUrl: healthUrlSchema.nullish(),
  backupBeforeDeploy: z.boolean().default(false),
});

export const jarTargetSchema = z
  .object({
    ...commonTargetFields,
    kind: z.literal("jar"),
    jarName: jarNameSchema,
    systemdUnit: systemdUnitSchema,
    healthUrl: healthUrlSchema.nullish(),
  })
  .strict();

// `deployDir` is the web root.
export const staticTargetSchema = z
  .object({ ...commonTargetFields, kind: z.literal("static") })
  .strict();

// `kind` defaults to compose when absent.
export const createTargetSchema = z.discriminatedUnion("kind", [
  composeTargetSchema,
  jarTargetSchema,
  staticTargetSchema,
]);

// The component and environment of a target are fixed once it exists: its history
// (builds, deployments) is keyed to them. The fields allowed for the target's own
// kind are checked in updateDeployTarget (see rejectForeignFields), since the
// kind is not in the body.
export const updateTargetSchema = z
  .object({
    kind: z.enum(deployTargetKindEnum.enumValues),
    serverId: uuidSchema,
    sourceBranch: branchSchema,
    autoDeploy: z.boolean(),
    deployDir: deployDirSchema,
    services: servicesSchema,
    tagVariable: tagVariableSchema,
    preStartCommand: preStartCommandSchema.nullable(),
    jarName: jarNameSchema,
    systemdUnit: systemdUnitSchema,
    healthUrl: healthUrlSchema.nullable(),
    healthTimeoutSeconds: healthTimeoutSchema,
    backupBeforeDeploy: z.boolean(),
  })
  .partial()
  .strict();

const FOREIGN_UPDATE_FIELDS = {
  jar: ["services", "tagVariable", "preStartCommand", "backupBeforeDeploy"],
  static: [
    "services",
    "tagVariable",
    "preStartCommand",
    "backupBeforeDeploy",
    "jarName",
    "systemdUnit",
    "healthUrl",
  ],
} as const satisfies Partial<
  Record<DeployTargetKind, readonly (keyof TargetChanges)[]>
>;
const COMPOSE_FOREIGN_UPDATE_FIELDS = [
  "jarName",
  "systemdUnit",
] as const satisfies readonly (keyof TargetChanges)[];

/** 400 when the update changes the kind or sets a field its kind does not have. */
function rejectForeignFields(target: DeployTarget, changes: TargetChanges) {
  if (changes.kind !== undefined) {
    throw new CodedHTTPException(
      400,
      "targetKindImmutable",
      "Target kind cannot change"
    );
  }
  const forbidden: readonly (keyof TargetChanges)[] =
    target.kind === "jar" || target.kind === "static"
      ? FOREIGN_UPDATE_FIELDS[target.kind]
      : COMPOSE_FOREIGN_UPDATE_FIELDS;
  const foreign = forbidden.filter((field) => changes[field] !== undefined);
  if (foreign.length > 0) {
    throw new CodedHTTPException(
      400,
      "targetFieldsForeign",
      `Not valid for a ${target.kind} target: ${foreign.join(", ")}`,
      { kind: target.kind, fields: foreign.join(", ") }
    );
  }
}

async function requireTarget(id: string): Promise<DeployTarget> {
  const target = await getTarget(id);
  if (!target) throw targetNotFound();
  return target;
}

async function requireServerInEnvironment(
  environmentId: string,
  serverId: string
) {
  if (!(await environmentUsesServer(environmentId, serverId))) {
    throw new CodedHTTPException(
      400,
      "targetServerNotInEnvironment",
      "Server is not used by this environment"
    );
  }
}

// The deploy writes the tag line itself, so the tag variable may not also be
// one of the environment's variables (the variables API refuses the reverse).
async function requireTagVariableFree(
  environmentId: string,
  tagVariable: string
) {
  if (await getVariable(environmentId, tagVariable)) {
    failTarget("tagVariableIsVariable");
  }
}

// Target fields whose old and new values go to the activity log. The others
// (the server's id, the pre-start command, which may carry a secret) are
// logged as "changed" only.
const LOGGED_VALUES = [
  "autoDeploy",
  "sourceBranch",
  "deployDir",
  "services",
  "tagVariable",
  "jarName",
  "systemdUnit",
  "healthUrl",
  "healthTimeoutSeconds",
  "backupBeforeDeploy",
] as const satisfies readonly (keyof DeployTarget)[];

type TargetChanges = z.infer<typeof updateTargetSchema>;

/**
 * A health URL as the activity log may show it: origin and path only, since
 * userinfo, query and fragment can carry credentials or tokens. Undefined
 * when it does not parse (the entry then says "changed").
 */
export function loggableHealthUrl(url: unknown): string | null | undefined {
  if (url === null) return null;
  if (typeof url !== "string" || !URL.canParse(url)) return undefined;
  const { origin, pathname } = new URL(url);
  return `${origin}${pathname}`;
}

/** One `name: old → new` (or `name: changed`) entry for the activity log. */
function describeChange(
  field: keyof TargetChanges,
  before: unknown,
  after: unknown
): string {
  if (!(LOGGED_VALUES as readonly string[]).includes(field)) {
    return `${field}: changed`;
  }
  if (field === "healthUrl") {
    const [from, to] = [loggableHealthUrl(before), loggableHealthUrl(after)];
    if (from === undefined || to === undefined) return `${field}: changed`;
    [before, after] = [from, to];
  }
  return `${field}: ${JSON.stringify(before)} → ${JSON.stringify(after)}`;
}

/**
 * The fields an update really changes, in schema order, and one entry each
 * for the activity log (see describeChange).
 */
export function describeTargetChanges(
  before: DeployTarget,
  changes: TargetChanges
): { fields: string[]; changes: string[] } {
  const fields = (
    Object.keys(updateTargetSchema.shape) as (keyof TargetChanges)[]
  ).filter(
    (field) =>
      changes[field] !== undefined &&
      JSON.stringify(changes[field]) !== JSON.stringify(before[field])
  );
  return {
    fields,
    changes: fields.map((field) =>
      describeChange(field, before[field], changes[field])
    ),
  };
}

/**
 * One activity entry for a change to a deploy target of an environment,
 * with the agent it came through (none from the UI).
 */
async function auditTarget(
  actorId: string,
  target: Pick<DeployTarget, "environmentId" | "componentKey">,
  action: string,
  data: Record<string, string>,
  via: WriteVia | undefined
): Promise<void> {
  // Runs after the change is committed: a failed lookup only costs the name.
  const environment = await getEnvironmentForLock(target.environmentId).catch(
    (error: unknown) => {
      console.error("Deploy target audit: environment lookup failed:", error);
      return null;
    }
  );
  await recordActivity({
    actorId,
    action,
    entityType: "environment",
    entityId: target.environmentId,
    data: {
      environment: environment?.name ?? target.environmentId,
      component: target.componentKey,
      ...data,
      ...viaActivityData(via),
    },
  });
}

type Component = NonNullable<Awaited<ReturnType<typeof getComponent>>>;

/** A saved target and the branches its pipeline file was not committed to. */
export type SavedDeployTarget = DeployTarget & {
  pipelineFileFailures: PipelineFileFailure[];
};

/** Whether Menara generates (and commits) the component's pipeline. */
function hasGeneratedPipeline(component: Component | undefined | null) {
  return component?.pipelineMode === "generated" && !!component.buildSpec;
}

/**
 * Commits the generated pipeline file to the target's source branch, adding
 * the branch to the build spec; the commit builds the branch. Runs after the
 * target is saved and never throws: the target stays saved and a failure is
 * returned (Review Focus 5).
 */
async function commitTargetBranch(
  component: Component,
  branch: string
): Promise<PipelineFileFailure[]> {
  try {
    return (await ensureComponentBranchFor(component, branch))
      .pipelineFileFailures;
  } catch (error) {
    if (!(error instanceof HTTPException)) {
      console.error("Committing the target's pipeline file failed", error);
    }
    return [
      {
        componentKey: component.componentKey,
        branch,
        code: null,
        error:
          error instanceof HTTPException
            ? error.message
            : "The pipeline file could not be committed",
      },
    ];
  }
}

export async function listDeployTargets(
  environmentId: string
): Promise<TargetState[]> {
  return listDeployTargetsFor(await accessScopeFromSession(), environmentId);
}

/** The Deploys page's targets with their deploy history, for an explicit scope. */
export async function listDeployTargetsFor(
  scope: AccessScope,
  environmentId: string
): Promise<TargetState[]> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { deploy: ["view"] }
  );
  return listTargetsForEnvironment(environmentId);
}

export async function listConfigComponentKeysForPage(
  environmentId: string
): Promise<string[]> {
  return listConfigComponentKeysFor(
    await accessScopeFromSession(),
    environmentId
  );
}

/**
 * The components a config-only environment holds runtime config for (empty
 * for any other environment), so the Deploys page can tell a client target
 * from a missing one. Same gate as the page.
 */
export async function listConfigComponentKeysFor(
  scope: AccessScope,
  environmentId: string
): Promise<string[]> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { deploy: ["view"] }
  );
  return listConfigComponentKeys(environmentId);
}

/**
 * One deployment as the Deploys page lists it, plus its component. Same gate
 * as the page (`deploy: view` on its environment); a missing or invisible
 * deployment, or a non-uuid id, is a 404. Its log is its run's output
 * (server/services/runs#getRunSnapshotFor).
 */
export async function getDeploymentFor(
  scope: AccessScope,
  deploymentId: string
): Promise<DeploymentEntry & { componentKey: string }> {
  if (!uuidSchema.safeParse(deploymentId).success) notFound();
  const deployment = await getDeploymentEntry(deploymentId);
  if (!deployment) notFound();
  await requireProjectPermissionIn(
    scope,
    { environmentId: deployment.environmentId },
    { deploy: ["view"] }
  );
  return deployment;
}

/**
 * The environment's target of a component, for a scope that may see the
 * Deploys page; a component without one is a 404 `targetNotFound` naming
 * the components that have one.
 */
export async function deployTargetOfComponentFor(
  scope: AccessScope,
  environmentId: string,
  componentKey: string
): Promise<DeployTarget> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { deploy: ["view"] }
  );
  const target = await getTargetForComponent(environmentId, componentKey);
  if (target) return target;
  const components = (await listTargetsForEnvironment(environmentId)).map(
    (t) => t.componentKey
  );
  throw targetNotFound({
    component: componentKey,
    components: components.join(", "),
  });
}

/**
 * The servers a target of the environment may deploy to (its services'),
 * for a scope that may see the Deploys page.
 */
export async function environmentServersFor(
  scope: AccessScope,
  environmentId: string
): Promise<{ id: string; name: string }[]> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { deploy: ["view"] }
  );
  return listEnvironmentServers(environmentId);
}

export async function createDeployTarget(
  input: z.infer<typeof createTargetSchema>
): Promise<SavedDeployTarget> {
  return createTarget(sessionActor, input);
}

/** createDeployTarget for a scope (an agent's); the activity row names it. */
export async function createDeployTargetFor(
  scope: AccessScope,
  input: z.infer<typeof createTargetSchema>,
  via?: WriteVia
): Promise<SavedDeployTarget> {
  return createTarget(scopeActor(scope, via), input);
}

async function createTarget(
  actor: Actor,
  input: z.infer<typeof createTargetSchema>
): Promise<SavedDeployTarget> {
  const { userId } = await actor.require(
    { environmentId: input.environmentId },
    { deploy: ["configure"] }
  );
  const component =
    (await getComponent(input.componentKey)) ?? failTarget("componentNotFound");
  // The pipeline commit below builds the branch; a manual target deploys
  // that build when it lands.
  const generated = hasGeneratedPipeline(component);
  await requireServerInEnvironment(input.environmentId, input.serverId);
  if (input.kind === "compose") {
    await requireTagVariableFree(input.environmentId, input.tagVariable);
  }
  let created: DeployTarget;
  try {
    created = await db.transaction(async (tx) => {
      // A target added while a teardown runs would never be brought down.
      if (await tearingDownIn(tx, input.environmentId)) {
        throw teardownRunningError();
      }
      return insertDeployTargetIn(tx, input, {
        deployNextBuild: generated && !input.autoDeploy,
      });
    });
  } catch (error) {
    if (isUniqueViolation(error)) return failTarget("targetDuplicate");
    throw error;
  }
  await auditTarget(userId, created, "deployTarget.created", {}, actor.via);
  return {
    ...created,
    pipelineFileFailures: generated
      ? await commitTargetBranch(component, created.sourceBranch)
      : [],
  };
}

/**
 * 400 when the target's dir conflicts with a static web root among the other
 * targets on its machine (see staticRootConflict).
 */
async function requireNoStaticRootConflict(
  tx: DbTransaction,
  target: Pick<DeployTarget, "kind" | "serverId" | "deployDir"> & {
    id?: string;
  }
) {
  const others = (await listTargetDirsOnMachine(target.serverId, tx)).filter(
    (other) => other.id !== target.id
  );
  const conflict = staticRootConflict(target, others);
  if (conflict) failTarget(conflict);
}

/**
 * Inserts a target inside the caller's transaction. An environment deploys any
 * service (there is no one-app-per-environment rule); the target's service
 * becomes one of its project's services in the same transaction. The kind must
 * be the service's (compose for a container service, else its artifact kind)
 * and its dir clear of static web roots on the machine. A second target for
 * the service surfaces as a unique violation.
 */
export async function insertDeployTargetIn(
  tx: DbTransaction,
  input: z.infer<typeof createTargetSchema>,
  flags: Pick<NewDeployTarget, "deployNextBuild"> = {}
): Promise<DeployTarget> {
  const service =
    (await getService(input.componentKey, tx)) ??
    failTarget("componentNotFound");
  const artifactKind = service.buildSpec?.artifact?.kind ?? null;
  if ((artifactKind ?? "compose") !== input.kind) {
    failTarget("targetKindMismatch");
  }
  await requireNoStaticRootConflict(tx, input);
  // Jar and static targets run no compose project: their `services` is empty.
  const row =
    input.kind === "compose"
      ? { ...input, preStartCommand: input.preStartCommand ?? null }
      : { ...input, services: [] };
  const target = await upsertTarget(
    {
      ...row,
      ...flags,
      healthUrl: ("healthUrl" in row && row.healthUrl) || null,
    },
    tx
  );
  // Silent auto-add (never a refusal, no activity): a target's service is
  // always one of its project's services.
  await recordTargetSourceIn(tx, {
    environmentId: input.environmentId,
    componentKey: input.componentKey,
    sourceBranch: input.sourceBranch,
  });
  return target;
}

export async function updateDeployTarget(
  id: string,
  changes: z.infer<typeof updateTargetSchema>
): Promise<SavedDeployTarget> {
  return updateTarget(sessionActor, id, changes);
}

/** updateDeployTarget for a scope (an agent's); the activity row names it. */
export async function updateDeployTargetFor(
  scope: AccessScope,
  id: string,
  changes: z.infer<typeof updateTargetSchema>,
  via?: WriteVia
): Promise<SavedDeployTarget> {
  return updateTarget(scopeActor(scope, via), id, changes);
}

async function updateTarget(
  actor: Actor,
  id: string,
  changes: z.infer<typeof updateTargetSchema>
): Promise<SavedDeployTarget> {
  const target = await requireTarget(id);
  const { userId } = await actor.require(
    { environmentId: target.environmentId },
    { deploy: ["configure"] }
  );
  rejectForeignFields(target, changes);
  if (changes.serverId) {
    await requireServerInEnvironment(target.environmentId, changes.serverId);
  }
  if (changes.tagVariable) {
    await requireTagVariableFree(target.environmentId, changes.tagVariable);
  }
  // Builds held by the deploy lock were meant for the old settings: once the
  // target stops auto-deploying or follows another branch, they must not
  // deploy on unlock. Same transaction as the change. (No deploy-lock row is
  // touched here, so the lock order of lib/deploy/repository is unaffected.)
  const branchChanged =
    changes.sourceBranch !== undefined &&
    changes.sourceBranch !== target.sourceBranch;
  const dropHeld = changes.autoDeploy === false || branchChanged;
  // A new branch of a generated component gets the pipeline file, whose
  // commit builds it; a manual target deploys that build when it lands.
  const component = branchChanged
    ? await getComponent(target.componentKey)
    : undefined;
  const commitBranch = hasGeneratedPipeline(component);
  const deployNextBuild =
    commitBranch && !(changes.autoDeploy ?? target.autoDeploy);
  const updated = await db.transaction(async (tx) => {
    // A target moved while a teardown runs would leave its stack behind.
    if (await tearingDownIn(tx, target.environmentId)) {
      throw teardownRunningError();
    }
    if (changes.deployDir !== undefined || changes.serverId !== undefined) {
      await requireNoStaticRootConflict(tx, {
        id,
        kind: target.kind,
        serverId: changes.serverId ?? target.serverId,
        deployDir: changes.deployDir ?? target.deployDir,
      });
    }
    const row = await upsertTarget(
      { ...changes, ...(deployNextBuild && { deployNextBuild }), id },
      tx
    );
    if (dropHeld) await supersedeHeldDeployments(id, tx);
    return row;
  });
  const changed = describeTargetChanges(target, changes);
  if (changed.fields.length > 0) {
    await auditTarget(
      userId,
      target,
      "deployTarget.updated",
      {
        fields: changed.fields.join(", "),
        changes: changed.changes.join("; "),
      },
      actor.via
    );
  }
  return {
    ...updated,
    pipelineFileFailures:
      commitBranch && component
        ? await commitTargetBranch(component, updated.sourceBranch)
        : [],
  };
}

export async function deleteDeployTarget(id: string): Promise<void> {
  return removeTarget(sessionActor, id);
}

/** deleteDeployTarget for a scope (an agent's); the activity row names it. */
export async function deleteDeployTargetFor(
  scope: AccessScope,
  id: string,
  via?: WriteVia
): Promise<void> {
  return removeTarget(scopeActor(scope, via), id);
}

async function removeTarget(actor: Actor, id: string): Promise<void> {
  const target = await requireTarget(id);
  const { userId } = await actor.require(
    { environmentId: target.environmentId },
    { deploy: ["configure"] }
  );
  await deleteTarget(id);
  await auditTarget(userId, target, "deployTarget.deleted", {}, actor.via);
}

// Only `auto` deployments are ever held; a manual deploy or rollback is
// refused while locked, so it always comes back queued with its run.
function queuedRun(requested: RequestedDeployment): {
  deploymentId: string;
  runId: string;
} {
  if (requested.status !== "queued") {
    throw new Error(`Deployment was ${requested.status}, not queued`);
  }
  return { deploymentId: requested.deploymentId, runId: requested.runId };
}

function requireDeployEnabled() {
  if (!process.env.DEPLOY_REGISTRY) fail(503, "Deploy disabled");
}

// The activity row of a manual deploy or rollback request, after it is
// queued. `target` names the target by its component, as the deployTarget.*
// rows do. A failed environment lookup only costs the name.
async function recordDeployRequest(
  action: "deploy.requested" | "deploy.rollbackRequested",
  actorId: string,
  target: DeployTarget,
  tag: string,
  via: WriteVia | undefined
): Promise<void> {
  const environment = await getEnvironmentForLock(target.environmentId).catch(
    (error: unknown) => {
      console.error("Deploy request audit: environment lookup failed:", error);
      return null;
    }
  );
  await recordActivity({
    actorId,
    action,
    entityType: "environment",
    entityId: target.environmentId,
    data: {
      environment: environment?.name ?? target.environmentId,
      target: target.componentKey,
      tag,
      ...viaActivityData(via),
    },
  });
}

/** Manual deploy of a tag that CI built for the target's component and branch. */
export async function deployTag(
  targetId: string,
  tag: string
): Promise<{ deploymentId: string; runId: string }> {
  return deployTagFor(await accessScopeFromSession(), targetId, tag);
}

/** deployTag for a scope (the session's, or an MCP token's). */
export async function deployTagFor(
  scope: AccessScope,
  targetId: string,
  tag: string,
  via?: WriteVia
): Promise<{ deploymentId: string; runId: string }> {
  const target = await requireTarget(targetId);
  await requireProjectPermissionIn(
    scope,
    { environmentId: target.environmentId },
    { deploy: ["run"] }
  );
  requireDeployEnabled();
  await assertNotDeployLocked(target.environmentId);
  const build = await findBuild(target.componentKey, tag);
  if (!build || build.branch !== target.sourceBranch) {
    throw new CodedHTTPException(404, "buildNotFound", "Build not found");
  }
  const queued = queuedRun(
    await requestDeployment({
      targetId: target.id,
      tag,
      trigger: "manual",
      userId: scope.userId,
      buildId: build?.id ?? null,
    })
  );
  await recordDeployRequest("deploy.requested", scope.userId, target, tag, via);
  return queued;
}

/**
 * Deploys the target's previous successful tag again, as a new deployment: the
 * latest successful tag other than the one the server currently runs (which,
 * after a failed deploy, is the last good release).
 */
export async function rollbackTarget(
  targetId: string
): Promise<{ deploymentId: string; runId: string }> {
  return rollbackTargetFor(await accessScopeFromSession(), targetId);
}

/** rollbackTarget for a scope (the session's, or an MCP token's). */
export async function rollbackTargetFor(
  scope: AccessScope,
  targetId: string,
  via?: WriteVia
): Promise<{ deploymentId: string; runId: string }> {
  const target = await requireTarget(targetId);
  await requireProjectPermissionIn(
    scope,
    { environmentId: target.environmentId },
    { deploy: ["rollback"] }
  );
  requireDeployEnabled();
  await assertNotDeployLocked(target.environmentId);
  const tag = (await getTagState(target.id)).previousTag;
  if (!tag) {
    throw new CodedHTTPException(
      409,
      "noPreviousDeploy",
      "No previous successful deploy"
    );
  }
  const build = await findBuild(target.componentKey, tag);
  const queued = queuedRun(
    await requestDeployment({
      targetId: target.id,
      tag,
      trigger: "rollback",
      userId: scope.userId,
      buildId: build?.id ?? null,
    })
  );
  await recordDeployRequest(
    "deploy.rollbackRequested",
    scope.userId,
    target,
    tag,
    via
  );
  return queued;
}
