import {
  type AccessScope,
  accessScopeFromSession,
  can,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import {
  branchPipelineUrlsByNumber,
  buildsOfPipelines,
  componentTargetBranches,
  getComponent,
  newestBuildReceivedAt,
} from "@/lib/apps";
import {
  type CiPipeline,
  type CiPipelineDetail,
  type CiPipelineStatus,
  type CiPipelineWorkflow,
  type CiProvider,
  CiProviderError,
  type CiStepLog,
} from "@/lib/ci/types";
import { parsePipelineNumber } from "@/lib/ci/woodpecker";
import { CodedHTTPException, forbidden, notFound } from "@/server/errors";
import {
  pipelineUrlFor,
  type StoredPipelineUrls,
  storedPipelineUrls,
} from "@/server/services/apps";
import { getProviderForConnection } from "@/server/services/ci-connections";
import { orgGrantAllowsIn } from "@/server/services/database-actor";

/**
 * A deploy target's pipelines that have not become a registered build
 * (spec D): read from Woodpecker on demand, with their steps and logs, and
 * canceled or restarted there. Viewing follows getActiveComponentBuildFor
 * (deploy:view on a project with a target of the component on that branch,
 * or integration:manage); cancel and restart follow triggerComponentBuildFor
 * (deploy:run likewise, or integration:manage). A deploy lock does not block
 * them: it holds deploys, not builds. Every call names the branch, and a
 * pipeline of another branch is answered as not found.
 */

export type PipelineState =
  /** Only a single pipeline's detail: a success a build registered. */
  | "registered"
  | "waiting"
  | "building"
  | "approval"
  | "failed"
  | "error"
  | "canceled"
  | "notRegistered";

export type ComponentPipeline = {
  number: number;
  state: PipelineState;
  status: CiPipelineStatus;
  commitSha: string;
  message: string | null;
  author: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Waiting for an agent longer than STALLED_AFTER_MS. */
  stalled: boolean;
  currentStep: string | null;
  failedStep: { name: string; exitCode: number } | null;
  errorMessage: string | null;
  url: string | null;
};

export type ComponentPipelineDetail = ComponentPipeline & {
  workflows: CiPipelineWorkflow[];
};

/** Log lines a step's log answers in the UI, and to an agent. */
export const UI_LOG_LINES = 5000;
export const AGENT_LOG_LINES = 300;
/** A pipeline pending this long gets the "no agent picked it up" hint. */
export const STALLED_AFTER_MS = 120_000;
/** How many of the branch's newest pipelines are considered. */
const PIPELINES_PAGE = 10;

const INTEGRATION_MANAGE = { integration: ["manage"] } as const;

const ACTIVE: ReadonlySet<CiPipelineStatus> = new Set<CiPipelineStatus>([
  "pending",
  "created",
  "running",
  "blocked",
]);

const STATES: Record<Exclude<CiPipelineStatus, "skipped">, PipelineState> = {
  pending: "waiting",
  created: "waiting",
  running: "building",
  blocked: "approval",
  failure: "failed",
  error: "error",
  killed: "canceled",
  canceled: "canceled",
  declined: "canceled",
  success: "notRegistered",
};

/** The Woodpecker status's state; null for a skipped pipeline (hidden). */
export function pipelineState(status: CiPipelineStatus): PipelineState | null {
  return status === "skipped" ? null : STATES[status];
}

const pipelineNotFound = (): never => {
  throw new CodedHTTPException(
    404,
    "pipelineNotFound",
    "The pipeline was not found"
  );
};

/**
 * A failed Woodpecker call as a coded refusal. The message is fixed: the
 * provider error's text is never passed on (it names the call, and must not
 * carry the connection's address or token into a response).
 */
function ciRefusal(error: unknown): never {
  const unavailable = () =>
    new CodedHTTPException(
      502,
      "ciUnavailable",
      "The CI server could not be reached"
    );
  // A body that is not JSON: the CI server (or a proxy before it) answered
  // something else.
  if (error instanceof SyntaxError) throw unavailable();
  if (!(error instanceof CiProviderError)) throw error;
  if (error.status === 401 || error.status === 403) {
    throw new CodedHTTPException(
      403,
      "ciForbidden",
      "The CI server refused the API token"
    );
  }
  if (error.status === 404) pipelineNotFound();
  throw unavailable();
}

async function ci<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    return ciRefusal(error);
  }
}

type Component = NonNullable<Awaited<ReturnType<typeof getComponent>>>;

/**
 * The service, after checking the caller may view (`deploy:view`) or run
 * (`deploy:run`) the branch's pipelines: on a project with a deploy target
 * of the service on that branch, or org integration:manage (a strong read
 * or write, as getActiveComponentBuildFor and triggerComponentBuildFor).
 */
async function requireBranchAccess(
  scope: AccessScope,
  componentKey: string,
  branch: string,
  right: "view" | "run",
  via: WriteVia | undefined
): Promise<Component> {
  const component = (await getComponent(componentKey)) ?? notFound();
  const mode = right === "view" ? "read" : "write";
  if (!(await orgGrantAllowsIn(scope, INTEGRATION_MANAGE, via, mode))) {
    const targets = await componentTargetBranches(component.componentKey);
    if (
      !targets.some(
        (t) =>
          t.sourceBranch === branch &&
          can(scope, t.projectId, { deploy: [right] })
      )
    ) {
      forbidden();
    }
  }
  return component;
}

const iso = (date: Date | null) => (date ? date.toISOString() : null);

function firstStep(
  workflows: CiPipelineWorkflow[],
  state: CiPipelineStatus
): CiPipelineWorkflow["steps"][number] | null {
  for (const workflow of workflows) {
    const step = workflow.steps.find((s) => s.state === state);
    if (step) return step;
  }
  return null;
}

function toComponentPipeline(
  pipeline: CiPipeline,
  state: PipelineState,
  detail: CiPipelineDetail | null,
  stored: StoredPipelineUrls,
  ciRepoId: string,
  now: number
): ComponentPipeline {
  const workflows = detail?.workflows ?? [];
  const failed = state === "failed" ? firstStep(workflows, "failure") : null;
  return {
    number: pipeline.number,
    state,
    status: pipeline.status,
    commitSha: pipeline.commitSha,
    message: pipeline.message,
    author: pipeline.author,
    createdAt: pipeline.createdAt.toISOString(),
    startedAt: iso(pipeline.startedAt),
    finishedAt: iso(pipeline.finishedAt),
    stalled:
      state === "waiting" &&
      now - pipeline.createdAt.getTime() > STALLED_AFTER_MS,
    currentStep:
      state === "building"
        ? (firstStep(workflows, "running")?.name ?? null)
        : null,
    failedStep: failed
      ? { name: failed.name, exitCode: failed.exitCode }
      : null,
    errorMessage: state === "error" ? (pipeline.errors[0] ?? null) : null,
    url: pipelineUrlFor(stored, ciRepoId, pipeline.number),
  };
}

/** How many of the branch's registered pipeline URLs are read for the cutoff. */
const REGISTERED_URLS_READ = 20;

/**
 * Whether a build registered the pipeline: one of `builds` (see
 * buildsOfPipelines) carries its URL of the repo, or is a build of `branch`
 * at its commit.
 */
function registeredBy(
  builds: { branch: string; commitSha: string; pipelineUrl: string | null }[],
  branch: string,
  ciRepoId: string
): (pipeline: CiPipeline) => boolean {
  const numbers = new Set(
    builds.flatMap((b) => parsePipelineNumber(b.pipelineUrl, ciRepoId) ?? [])
  );
  const commits = new Set(
    builds.filter((b) => b.branch === branch).map((b) => b.commitSha)
  );
  return (p) =>
    numbers.has(p.number) || (p.commitSha !== "" && commits.has(p.commitSha));
}

/**
 * The pipelines to show among the branch's newest: not registered (see
 * registeredBy), not skipped, and either active or newer than the branch's
 * newest registered pipeline: a higher number than the highest one a build
 * URL of the branch names, or, when no build of the branch has such a URL,
 * created after the branch's newest build arrived (every one when the
 * branch has no build). Newest first.
 */
async function unregisteredPipelines(
  component: Component,
  branch: string,
  ciRepoId: string,
  pipelines: CiPipeline[]
): Promise<CiPipeline[]> {
  const candidates = pipelines.filter((p) => p.status !== "skipped");
  if (candidates.length === 0) return [];
  const [registered, branchUrls] = await Promise.all([
    buildsOfPipelines(
      component.componentKey,
      branch,
      ciRepoId,
      candidates.map((p) => p.number),
      candidates.map((p) => p.commitSha)
    ),
    branchPipelineUrlsByNumber(
      component.componentKey,
      branch,
      ciRepoId,
      REGISTERED_URLS_READ
    ),
  ]);
  const isRegistered = registeredBy(registered, branch, ciRepoId);
  const newestNumber = branchUrls
    .map((url) => parsePipelineNumber(url, ciRepoId))
    .find((n) => n !== null);
  let isNewer: (p: CiPipeline) => boolean;
  if (newestNumber != null) {
    isNewer = (p) => p.number > newestNumber;
  } else {
    const newestBuild = await newestBuildReceivedAt(
      component.componentKey,
      branch
    );
    isNewer = (p) =>
      !newestBuild || p.createdAt.getTime() > newestBuild.getTime();
  }
  return candidates
    .filter((p) => !isRegistered(p) && (ACTIVE.has(p.status) || isNewer(p)))
    .sort((a, b) => b.number - a.number);
}

/** The session's scope; see listComponentPipelinesFor. */
export async function listComponentPipelines(
  componentKey: string,
  branch: string
): Promise<{ pipelines: ComponentPipeline[]; ciUnavailable: boolean }> {
  return listComponentPipelinesFor(
    await accessScopeFromSession(),
    componentKey,
    branch
  );
}

/**
 * The branch's pipelines that have not become a registered build, newest
 * first. A failing CI (or connection) answers `ciUnavailable: true` with no
 * pipelines (logged): the Deploys page must not break over it.
 */
export async function listComponentPipelinesFor(
  scope: AccessScope,
  componentKey: string,
  branch: string,
  via?: WriteVia
): Promise<{ pipelines: ComponentPipeline[]; ciUnavailable: boolean }> {
  const component = await requireBranchAccess(
    scope,
    componentKey,
    branch,
    "view",
    via
  );
  const ciRepoId = component.ciRepoId;
  if (!ciRepoId) return { pipelines: [], ciUnavailable: false };
  let provider: CiProvider;
  let pipelines: CiPipeline[];
  try {
    provider = await getProviderForConnection(component.ciConnectionId);
    pipelines = await provider.listPipelines(ciRepoId, branch, PIPELINES_PAGE);
  } catch (error) {
    console.error("Reading the branch's pipelines failed", error);
    return { pipelines: [], ciUnavailable: true };
  }
  const shown = await unregisteredPipelines(
    component,
    branch,
    ciRepoId,
    pipelines
  );
  if (shown.length === 0) return { pipelines: [], ciUnavailable: false };
  const stored = await storedPipelineUrls(component, ciRepoId);
  const now = Date.now();
  const result = await Promise.all(
    shown.map(async (pipeline) => {
      const state = pipelineState(pipeline.status) as PipelineState;
      // Steps only where the row names one: the running or the failed step.
      const detail =
        state === "building" || state === "failed"
          ? await provider
              .getPipelineDetail(ciRepoId, pipeline.number)
              .catch(() => null)
          : null;
      return toComponentPipeline(
        pipeline,
        state,
        detail,
        stored,
        ciRepoId,
        now
      );
    })
  );
  return { pipelines: result, ciUnavailable: false };
}

/**
 * The pipeline `number` with its steps, only when it is a push or manual
 * pipeline of `branch` of the component's repository; else pipelineNotFound.
 */
async function requireBranchPipeline(
  component: Component,
  branch: string,
  number: number
): Promise<{
  provider: CiProvider;
  ciRepoId: string;
  pipeline: CiPipelineDetail;
}> {
  const ciRepoId = component.ciRepoId ?? pipelineNotFound();
  const provider = await getProviderForConnection(component.ciConnectionId);
  const pipeline = await ci(() => provider.getPipelineDetail(ciRepoId, number));
  if (
    !pipeline ||
    pipeline.number !== number ||
    pipeline.branch !== branch ||
    (pipeline.event !== "push" && pipeline.event !== "manual")
  ) {
    return pipelineNotFound();
  }
  return { provider, ciRepoId, pipeline };
}

/** The session's scope; see getComponentPipelineFor. */
export async function getComponentPipeline(
  componentKey: string,
  branch: string,
  number: number
): Promise<ComponentPipelineDetail> {
  return getComponentPipelineFor(
    await accessScopeFromSession(),
    componentKey,
    branch,
    number
  );
}

/**
 * One pipeline of the branch with its workflows and steps. Unlike the list,
 * a success a build registered (same rule) is answered, as `registered`.
 */
export async function getComponentPipelineFor(
  scope: AccessScope,
  componentKey: string,
  branch: string,
  number: number,
  via?: WriteVia
): Promise<ComponentPipelineDetail> {
  const component = await requireBranchAccess(
    scope,
    componentKey,
    branch,
    "view",
    via
  );
  const { ciRepoId, pipeline } = await requireBranchPipeline(
    component,
    branch,
    number
  );
  let state = pipelineState(pipeline.status) ?? pipelineNotFound();
  if (state === "notRegistered") {
    const builds = await buildsOfPipelines(
      component.componentKey,
      branch,
      ciRepoId,
      [pipeline.number],
      [pipeline.commitSha]
    );
    if (registeredBy(builds, branch, ciRepoId)(pipeline)) state = "registered";
  }
  const stored = await storedPipelineUrls(component, ciRepoId);
  return {
    ...toComponentPipeline(
      pipeline,
      state,
      pipeline,
      stored,
      ciRepoId,
      Date.now()
    ),
    workflows: pipeline.workflows,
  };
}

/** The session's scope, capped at UI_LOG_LINES; see getComponentPipelineLogFor. */
export async function getComponentPipelineLog(
  componentKey: string,
  branch: string,
  number: number,
  stepId: number
): Promise<CiStepLog> {
  return getComponentPipelineLogFor(
    await accessScopeFromSession(),
    componentKey,
    branch,
    number,
    stepId,
    UI_LOG_LINES
  );
}

/**
 * The last `maxLines` (at most UI_LOG_LINES) lines of a step of a pipeline
 * of the branch; a step of another pipeline is not found. Passed through as
 * Woodpecker answers it (it masks registered secrets) and never logged.
 */
export async function getComponentPipelineLogFor(
  scope: AccessScope,
  componentKey: string,
  branch: string,
  number: number,
  stepId: number,
  maxLines: number,
  via?: WriteVia
): Promise<CiStepLog> {
  const component = await requireBranchAccess(
    scope,
    componentKey,
    branch,
    "view",
    via
  );
  const { provider, ciRepoId, pipeline } = await requireBranchPipeline(
    component,
    branch,
    number
  );
  if (!pipeline.workflows.some((w) => w.steps.some((s) => s.id === stepId))) {
    return pipelineNotFound();
  }
  const lines = Math.max(1, Math.min(Math.trunc(maxLines), UI_LOG_LINES));
  return ci(() => provider.getStepLog(ciRepoId, number, stepId, lines));
}

/** The session's scope; see cancelComponentPipelineFor. */
export async function cancelComponentPipeline(
  componentKey: string,
  branch: string,
  number: number
): Promise<{ number: number }> {
  return cancelComponentPipelineFor(
    await accessScopeFromSession(),
    componentKey,
    branch,
    number
  );
}

/** Cancels an active pipeline of the branch (409 pipelineNotActive otherwise). */
export async function cancelComponentPipelineFor(
  scope: AccessScope,
  componentKey: string,
  branch: string,
  number: number,
  via?: WriteVia
): Promise<{ number: number }> {
  const component = await requireBranchAccess(
    scope,
    componentKey,
    branch,
    "run",
    via
  );
  const { provider, ciRepoId, pipeline } = await requireBranchPipeline(
    component,
    branch,
    number
  );
  if (!ACTIVE.has(pipeline.status)) {
    throw new CodedHTTPException(
      409,
      "pipelineNotActive",
      "The pipeline is no longer running"
    );
  }
  await ci(() => provider.cancelPipeline(ciRepoId, number));
  await recordActivity({
    actorId: scope.userId,
    action: "app.build.cancel",
    entityType: "service",
    data: {
      component: component.componentKey,
      branch,
      number,
      ...viaActivityData(via),
    },
  });
  return { number };
}

/** The session's scope; see restartComponentPipelineFor. */
export async function restartComponentPipeline(
  componentKey: string,
  branch: string,
  number: number
): Promise<{ number: number }> {
  return restartComponentPipelineFor(
    await accessScopeFromSession(),
    componentKey,
    branch,
    number
  );
}

/**
 * Restarts a finished pipeline of the branch (409 pipelineActive while it
 * is active); resolves with the new pipeline's number.
 */
export async function restartComponentPipelineFor(
  scope: AccessScope,
  componentKey: string,
  branch: string,
  number: number,
  via?: WriteVia
): Promise<{ number: number }> {
  const component = await requireBranchAccess(
    scope,
    componentKey,
    branch,
    "run",
    via
  );
  const { provider, ciRepoId, pipeline } = await requireBranchPipeline(
    component,
    branch,
    number
  );
  if (ACTIVE.has(pipeline.status)) {
    throw new CodedHTTPException(
      409,
      "pipelineActive",
      "The pipeline is still running"
    );
  }
  const restarted = await ci(() => provider.restartPipeline(ciRepoId, number));
  await recordActivity({
    actorId: scope.userId,
    action: "app.build.restart",
    entityType: "service",
    data: {
      component: component.componentKey,
      branch,
      number,
      newNumber: restarted.number,
      ...viaActivityData(via),
    },
  });
  return { number: restarted.number };
}
