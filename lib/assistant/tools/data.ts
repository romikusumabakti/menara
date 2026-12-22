import { stripVTControlCharacters } from "node:util";
import { type FlexibleSchema, jsonSchema } from "ai";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { problemChecks } from "@/components/health-check-label";
import { type OrgScope, requireOrgPermissionIn } from "@/lib/access-scope";
import { db } from "@/lib/db";
import { type EnvironmentListItem, labels } from "@/lib/db/schema";
import { resolveEnvironmentBySlug } from "@/lib/environment-slug";
import { stopMarkers } from "@/lib/health/status";
import type { EnvironmentHealth } from "@/lib/health/types";
import { listPeopleFor } from "@/lib/people/queries";
import type { OrgPermissions } from "@/lib/permissions";
import { APP_TIMEZONE, zonedDayStart, zonedToday } from "@/lib/timezone";
import { callName } from "@/lib/user-display";
import {
  issuePrioritySchema,
  issueStatusSchema,
  issueTypeSchema,
} from "@/lib/validation";
import {
  countActivitySinceFor,
  listActivityFor,
} from "@/server/services/activity";
import { listProjectBuildsFor } from "@/server/services/deploy-builds";
import { getDeployLockStateFor } from "@/server/services/deploy-locks";
import {
  getDeploymentFor,
  listDeployTargetsFor,
} from "@/server/services/deploys";
import {
  getEnvironmentRunningFor,
  listEnvironmentsFor,
} from "@/server/services/environments";
import {
  countIssuesByProjectFor,
  getIssueDetailFor,
  listAllIssuesFor,
} from "@/server/services/issues";
import {
  getEnvironmentKpisFor,
  getRunSnapshotFor,
  type KpiEntry,
} from "@/server/services/runs";
import { getServerFor, getServersFor } from "@/server/services/servers";
import {
  getAllServiceStatusesFor,
  getServiceLogsFor,
} from "@/server/services/services";
import { redactPii } from "../pii-filter";
import { REDACTED_LINE, redactSecretLines } from "../secret-filter";
import type { AssistantViewer, ProjectEntry } from "../viewer";
import type { ToolMeta, ToolResult } from "./code";
import {
  clamp,
  compact,
  type DataContext,
  environmentByRef,
  envRef,
  fail,
  iso,
  mapLimit,
  ok,
  personMatchesQuery,
  projectByKey,
  safeText,
  unknownEnvironment,
  unknownProjectError,
  withWithheld,
} from "./data-shared";
import {
  DEFAULT_ISSUE_LIST_LIMIT,
  ISSUE_LIST_LIMIT,
  listIssuesTool,
} from "./issues";
import { personRef, projectRef } from "./links";

/**
 * Data tools: read-only views of Menara data (environments, live status,
 * deploys, builds, Menara issues, people, servers, activity). Each one calls
 * the page's own service core (the xxxFor functions) with the viewer's
 * AccessScope, so the assistant sees exactly what the pages show that user.
 * Results are compact: nulls dropped, lists capped, free text redacted with
 * the secret filter.
 */

/** Live status probes (SSH) per turn; more environments are "not checked". */
export const STATUS_PROBES_PER_TURN = 10;
/** A probe that has not answered by then reports every service unknown. */
export const STATUS_PROBE_TIMEOUT_MS = 30_000;
/** Most deploys, builds and issue hits one call returns. */
export const DATA_LIST_LIMIT = 20;
export const DEFAULT_LIST_LIMIT = 10;
export const MAX_ENVIRONMENTS = 100;
/** Environments whose deploy state list_environments reads at once. */
const ENVIRONMENT_STATE_CONCURRENCY = 5;
export const MAX_PEOPLE = 200;
export const OVERVIEW_PROJECT_LIMIT = 10;
export const OVERVIEW_ENVIRONMENTS_PER_PROJECT = 10;
export const MAX_SERVERS = 100;
export const ACTIVITY_LIMIT = 50;
export const DEFAULT_ACTIVITY_LIMIT = 20;
export const DEPLOY_LOG_LINES = 200;
export const MAX_DEPLOY_LOG_BYTES = 32 * 1024;
export const SERVICE_LOG_LINES = 200;
export const DEFAULT_SERVICE_LOG_LINES = 100;
export const MAX_SERVICE_LOG_BYTES = 32 * 1024;
/** The longest `since` the tool takes (7 days). */
export const MAX_LOG_SINCE_SECONDS = 7 * 24 * 3600;

/** The service cores the tools read through (tests replace them). */
export type DataCores = {
  listEnvironments: typeof listEnvironmentsFor;
  getEnvironmentRunning: typeof getEnvironmentRunningFor;
  getServiceStatuses: typeof getAllServiceStatusesFor;
  getDeployLockState: typeof getDeployLockStateFor;
  getServiceLogs: typeof getServiceLogsFor;
  getEnvironmentKpis: typeof getEnvironmentKpisFor;
  listDeployTargets: typeof listDeployTargetsFor;
  getDeployment: typeof getDeploymentFor;
  getRunSnapshot: typeof getRunSnapshotFor;
  listProjectBuilds: typeof listProjectBuildsFor;
  listIssues: typeof listAllIssuesFor;
  getIssueDetail: typeof getIssueDetailFor;
  listPeople: typeof listPeopleFor;
  getServers: typeof getServersFor;
  getServer: typeof getServerFor;
  listActivity: typeof listActivityFor;
  countActivitySince: typeof countActivitySinceFor;
  countIssuesByProject: typeof countIssuesByProjectFor;
  /** The environment an old (renamed) slug still names, if any. */
  resolveEnvironmentSlug: typeof resolveEnvironmentBySlug;
  /** Display names of environment owners, by user id. */
  ownerNames: (ids: string[]) => Promise<Map<string, string>>;
  /** Every workspace label (they belong to no project). */
  listLabels: () => Promise<{ id: string; name: string }[]>;
};

async function ownerNames(ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db.query.users.findMany({
    where: { id: { in: ids } },
    columns: { id: true, name: true, preferredName: true },
  });
  return new Map(rows.map((u) => [u.id, callName(u)]));
}

async function listLabels() {
  return db.select({ id: labels.id, name: labels.name }).from(labels);
}

export const DATA_CORES: DataCores = {
  listEnvironments: listEnvironmentsFor,
  getEnvironmentRunning: getEnvironmentRunningFor,
  getServiceStatuses: getAllServiceStatusesFor,
  getDeployLockState: getDeployLockStateFor,
  getServiceLogs: getServiceLogsFor,
  getEnvironmentKpis: getEnvironmentKpisFor,
  listDeployTargets: listDeployTargetsFor,
  getDeployment: getDeploymentFor,
  getRunSnapshot: getRunSnapshotFor,
  listProjectBuilds: listProjectBuildsFor,
  listIssues: listAllIssuesFor,
  getIssueDetail: getIssueDetailFor,
  listPeople: listPeopleFor,
  getServers: getServersFor,
  getServer: getServerFor,
  listActivity: listActivityFor,
  countActivitySince: countActivitySinceFor,
  countIssuesByProject: countIssuesByProjectFor,
  resolveEnvironmentSlug: resolveEnvironmentBySlug,
  ownerNames,
  listLabels,
};

type ServiceStatus = { role: string; state: string; error?: string };

export type EnvironmentStatus = {
  environment: string;
  name: string;
  /** False when the live probe was not run (STATUS_PROBES_PER_TURN). */
  checked: boolean;
  reason?: "limit";
  services?: ServiceStatus[];
  running?: Record<string, unknown>[];
  lock?: Record<string, unknown>;
  heldDeploys?: number;
  lastBackup?: { at: string | null; status: string };
  lastRestore?: { at: string | null; status: string };
  lastMockTime?: { at: string | null; status: string };
  /** The background health check's stored result; null when not monitored. */
  storedHealth?: Record<string, unknown> | null;
};

/**
 * The data state of one turn: the viewer's projects and environments
 * (loaded once) and the live status probes (memoised per environment, at
 * most STATUS_PROBES_PER_TURN distinct environments).
 */
export type DataTurn = {
  cores: DataCores;
  /** The zone the user reads dates in (bare dates in tool inputs). */
  timeZone: string;
  projects: () => Promise<ProjectEntry[]>;
  environments: () => Promise<EnvironmentListItem[]>;
  probe: (environment: EnvironmentListItem) => Promise<ServiceStatus[] | null>;
};

export type DataTurnOptions = {
  /** The viewer's visible projects. */
  projects: () => Promise<ProjectEntry[]>;
  cores?: Partial<DataCores>;
  /** The user's IANA zone; defaults to APP_TIMEZONE. */
  timeZone?: string;
  probeTimeoutMs?: number;
};

function once<T>(load: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => {
    value ??= load().catch((error) => {
      value = undefined;
      throw error;
    });
    return value;
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`status probe timed out after ${ms}ms`)),
        ms
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

export function createDataTurn(
  viewer: AssistantViewer,
  options: DataTurnOptions
): DataTurn {
  const cores = { ...DATA_CORES, ...options.cores };
  const timeoutMs = options.probeTimeoutMs ?? STATUS_PROBE_TIMEOUT_MS;
  const probes = new Map<string, Promise<ServiceStatus[]>>();
  const unknown = (env: EnvironmentListItem): ServiceStatus[] =>
    env.serviceRoles.map((role) => ({ role, state: "unknown" }));

  return {
    cores,
    timeZone: options.timeZone ?? APP_TIMEZONE,
    projects: once(options.projects),
    environments: once(() => cores.listEnvironments(viewer.scope)),
    probe: (env) => {
      const known = probes.get(env.id);
      if (known) return known;
      if (probes.size >= STATUS_PROBES_PER_TURN) return Promise.resolve(null);
      const run = withTimeout(
        cores.getServiceStatuses(viewer.scope, env.id),
        timeoutMs
      ).then(
        (results) =>
          results.map((r) => ({
            role: r.role,
            state: r.state,
            ...(r.error ? { error: safeText(r.error).text ?? "" } : {}),
          })),
        (error) => {
          // A refusal is not a probe failure: the caller reports it.
          if (error instanceof HTTPException) throw error;
          console.error("[assistant] status probe failed", error);
          return unknown(env);
        }
      );
      probes.set(env.id, run);
      return run;
    },
  };
}

// --- definitions ------------------------------------------------------------

const str = (description: string) => z.string().describe(description);
const nullable = <T extends z.ZodType>(type: T, description: string) =>
  type.nullable().describe(description);
const empty = z.strictObject({});

const SERVICE_ROLES = ["db", "backend", "frontend"] as const;
const ISSUE_STATUSES = issueStatusSchema.options;
const ISSUE_TYPES = issueTypeSchema.options;
const ISSUE_PRIORITIES = issuePrioritySchema.options;

const environmentArg = str(
  'Environment as "PROJECTKEY/slug" (from list_environments, e.g. "ACME/uat") or its id.'
);

/** What the stored health means, shared by the two tools that return it. */
const HEALTH_NOTE =
  "health is refreshed every 5 minutes by a background check of the environment URL and its services, not live: status is up (every check passed), down (the URL or a service failed), unknown (nothing is down but at least one check could not run, or the status is not confirmed yet) or stopped (stopped on purpose from Menara; stoppedOnPurpose lists each role stopped and when), with since (when the status last changed), checkedAt, and failing (the checks that did not pass, as codes: a url code such as timeout, or a service role and state; omitted when every check passed).";

/** Tools every viewer gets, in order. */
const ALWAYS = {
  list_environments: {
    description: `List the Menara environments the user can see (at most ${MAX_ENVIRONMENTS}): reference ("PROJECTKEY/slug"), name, kind, URL, owner. With a project, each environment also has its last deploy (status, time, tag) and whether deploys are locked (by whom, until when, and why if a reason was given); without one these are left out, so pass a project or use get_environment_status. Each environment also has its stored health (null when it is not monitored): ${HEALTH_NOTE} Database data only; use get_environment_status for live service state and running versions.`,
    inputSchema: z.strictObject({
      project: nullable(
        z.string(),
        'Only this project key (e.g. "ACME"); null for every project.'
      ),
    }),
  },
  get_environment_status: {
    description: `Live state of one environment, as its dashboard shows it: each service running/stopped/not-found/unknown (live check), the version each component runs, an active deploy lock, and the last backup, restore and mock-time runs. At most ${STATUS_PROBES_PER_TURN} environments are checked live per answer; beyond that "checked" is false (reason "limit"). "unknown" means the check failed; storedHealth is the background check's last result (null when not monitored): ${HEALTH_NOTE} An empty services list means no services are registered for the environment in Menara, so nothing could be checked live.`,
    inputSchema: z.strictObject({ environment: environmentArg }),
  },
  get_service_logs: {
    description: `The last lines of one running service's logs (docker, kubectl or journalctl, as the Logs page shows them; at most ${SERVICE_LOG_LINES} lines, ${MAX_SERVICE_LOG_BYTES / 1024} KiB), optionally only the recent ones. Needs the Logs page's permission on that environment; a shared database container's logs are limited as on the Logs page. Lines holding credentials are redacted, and personal identifiers (emails, NIK, NPWP, phone and card numbers) are replaced by [redacted …] markers. Use it to see why a service fails at runtime; the deploy's own log is get_deploy.`,
    inputSchema: z.strictObject({
      environment: environmentArg,
      role: z
        .enum(SERVICE_ROLES)
        .describe("Which service: db, backend or frontend."),
      lines: nullable(
        z.number(),
        `How many lines (whole number, at most ${SERVICE_LOG_LINES}). Default ${DEFAULT_SERVICE_LOG_LINES}.`
      ),
      since: nullable(
        z.string(),
        'Only entries from the last duration, e.g. "30m", "2h" or "1d" (s, m, h or d; at most 7d); null for no limit.'
      ),
    }),
  },
  list_deploys: {
    description: `Deploy history of one environment, newest first, up to ${DATA_LIST_LIMIT} (as many as the Deploys page keeps): component, tag, status, trigger, who, when, duration, branch and commit; plus each component's current and previous tag.`,
    inputSchema: z.strictObject({
      environment: environmentArg,
      limit: nullable(
        z.number(),
        `How many deploys (whole number, at most ${DATA_LIST_LIMIT}). Default ${DEFAULT_LIST_LIMIT}.`
      ),
    }),
  },
  get_deploy: {
    description: `One deploy by id (from list_deploys) with the tail of its log (last ${DEPLOY_LOG_LINES} lines; lines holding credentials are redacted). Use it to explain a failed deploy.`,
    inputSchema: z.strictObject({ id: str("Deploy id from list_deploys.") }),
  },
  list_builds: {
    description: `Recent CI builds of a project's deployed components and branches, newest first (at most ${DATA_LIST_LIMIT}): component, branch, tag, commit, who pushed, commit message.`,
    inputSchema: z.strictObject({
      project: str('Project key, e.g. "ACME".'),
      limit: nullable(
        z.number(),
        `How many builds (whole number, at most ${DATA_LIST_LIMIT}). Default ${DEFAULT_LIST_LIMIT}.`
      ),
    }),
  },
  list_issues: {
    description: `List or search the Menara issues (any status unless filtered) with the Issues page's filters, most recently updated first by default. "total" counts every match; at most ${ISSUE_LIST_LIMIT} rows come back per call (default ${DEFAULT_ISSUE_LIST_LIMIT}), so page with offset. Each row has the Menara key and, for issues mirrored from Jira, the jiraKey. Dates are YYYY-MM-DD (the user's local day; "to" includes that whole day) or an ISO datetime with an offset. Read one issue with get_issue.`,
    inputSchema: z.strictObject({
      query: nullable(
        z.string(),
        'Text over title, description, comments and key (e.g. "ACME-12"); null for no text filter.'
      ),
      project: nullable(z.string(), "Only this project key; null for all."),
      status: nullable(
        z.array(z.enum(ISSUE_STATUSES)),
        "Only these statuses; null for every status."
      ),
      type: nullable(
        z.array(z.enum(ISSUE_TYPES)),
        "Only these types; null for all."
      ),
      priority: nullable(
        z.array(z.enum(ISSUE_PRIORITIES)),
        "Only these priorities; null for all."
      ),
      assignee: nullable(
        z.string(),
        '"me", "unassigned", or a person (name, email or id); null for anyone.'
      ),
      reporter: nullable(
        z.string(),
        'Who created it: "me" or a person (name, email or id); null for anyone.'
      ),
      labels: nullable(
        z.array(z.string()),
        "Issues with any of these label names; null for no label filter."
      ),
      environment: nullable(
        z.string(),
        'Environment as "PROJECTKEY/slug" or its id; null for any.'
      ),
      created_from: nullable(z.string(), "Created on or after this date."),
      created_to: nullable(z.string(), "Created on or before this date."),
      updated_from: nullable(z.string(), "Updated on or after this date."),
      updated_to: nullable(z.string(), "Updated on or before this date."),
      sort: nullable(
        z.enum(["updated", "created", "priority"]),
        "Sort field. Default updated."
      ),
      order: nullable(
        z.enum(["asc", "desc"]),
        "Sort order. Default desc (newest, highest priority first)."
      ),
      limit: nullable(
        z.number(),
        `How many rows (whole number, at most ${ISSUE_LIST_LIMIT}). Default ${DEFAULT_ISSUE_LIST_LIMIT}.`
      ),
      offset: nullable(
        z.number(),
        "Rows to skip, to read the next page. Default 0."
      ),
    }),
  },
  list_people: {
    description: `People in Menara as the People page shows them (at most ${MAX_PEOPLE}): name, what they like to be called, email, title, job role and the keys of the projects they can see (the top-level projects list gives each key's name and url).`,
    inputSchema: z.strictObject({
      project: nullable(
        z.string(),
        "Only people who can see this project key; null for everyone."
      ),
      query: nullable(
        z.string(),
        "Find people whose name, email or title contains this text (case- and accent-insensitive); null for everyone."
      ),
    }),
  },
  get_overview: {
    description: `A one-call summary of the user's projects in Menara (at most ${OVERVIEW_PROJECT_LIMIT}, most recently active first): each environment's last deploy and whether one is running or failed, the open and in-progress issue counts and how many issues changed today, plus today's activity count where the user may read the log. Reads stored data only; it never probes live services (use get_environment_status for that).`,
    inputSchema: jsonSchema<Record<string, never>>({
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    }),
  },
} as const;

/** Tools behind an org permission, as the matching page. */
const GATED = {
  list_servers: {
    description: `List the servers Menara manages (at most ${MAX_SERVERS}): name, host, placement. No credentials.`,
    // Written out: zod emits no `required` for an empty object, and strict
    // tools expect the (empty) list.
    inputSchema: jsonSchema<Record<string, never>>({
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    }),
    perms: { server: ["read"] },
  },
  get_server: {
    description:
      "One server by name or id: host, user, sign-in kind, placement, and its last preflight scan (runtimes, disk). No credentials.",
    inputSchema: z.strictObject({ server: str("Server name or id.") }),
    perms: { server: ["read"] },
  },
  recent_activity: {
    description: `The Menara activity log, newest first (at most ${ACTIVITY_LIMIT}): action, who, when and its details.`,
    inputSchema: z.strictObject({
      limit: nullable(
        z.number(),
        `How many entries (whole number, at most ${ACTIVITY_LIMIT}). Default ${DEFAULT_ACTIVITY_LIMIT}.`
      ),
    }),
    perms: { audit: ["read"] },
  },
} as const satisfies Record<
  string,
  {
    description: string;
    inputSchema: FlexibleSchema<unknown>;
    perms: OrgPermissions;
  }
>;

export type DataToolName = keyof typeof ALWAYS | keyof typeof GATED;

export const DATA_TOOL_NAMES = [
  ...Object.keys(ALWAYS),
  ...Object.keys(GATED),
] as DataToolName[];

export function isDataTool(name: string): name is DataToolName {
  return Object.hasOwn(ALWAYS, name) || Object.hasOwn(GATED, name);
}

/** The org decision the page makes (requireOrgPermissionIn), as a boolean. */
function orgAllows(scope: OrgScope, perms: OrgPermissions): boolean {
  try {
    requireOrgPermissionIn(scope, perms);
    return true;
  } catch (error) {
    if (error instanceof HTTPException) return false;
    throw error;
  }
}

/** What the model is told a data tool does, whoever asks. */
export function dataToolDescription(name: DataToolName): string {
  return Object.hasOwn(ALWAYS, name)
    ? ALWAYS[name as keyof typeof ALWAYS].description
    : GATED[name as keyof typeof GATED].description;
}

/** The input schema the model is sent for a data tool (strict, described). */
export function dataToolInputSchema(
  name: DataToolName
): FlexibleSchema<unknown> {
  return Object.hasOwn(ALWAYS, name)
    ? ALWAYS[name as keyof typeof ALWAYS].inputSchema
    : GATED[name as keyof typeof GATED].inputSchema;
}

/** The org permission a gated data tool needs (its page's); null: none. */
export function dataToolPermission(name: DataToolName): OrgPermissions | null {
  return Object.hasOwn(GATED, name)
    ? GATED[name as keyof typeof GATED].perms
    : null;
}

export function dataToolOffered(
  viewer: AssistantViewer,
  name: DataToolName
): boolean {
  if (Object.hasOwn(ALWAYS, name)) return true;
  const gated = GATED[name as keyof typeof GATED];
  return gated !== undefined && orgAllows(viewer.scope, gated.perms);
}

const limit = z.number().nullish();

/** Validation, independent of the schemas the model sees. */
export const DATA_INPUTS = {
  list_environments: z.strictObject({ project: z.string().nullish() }),
  get_environment_status: z.strictObject({ environment: z.string() }),
  list_deploys: z.strictObject({ environment: z.string(), limit }),
  get_service_logs: z.strictObject({
    environment: z.string(),
    role: z.string(),
    lines: limit,
    since: z.string().nullish(),
  }),
  get_deploy: z.strictObject({ id: z.string() }),
  list_builds: z.strictObject({ project: z.string(), limit }),
  list_issues: z.strictObject({
    query: z.string().nullish(),
    project: z.string().nullish(),
    status: z.array(z.enum(ISSUE_STATUSES)).nullish(),
    type: z.array(z.enum(ISSUE_TYPES)).nullish(),
    priority: z.array(z.enum(ISSUE_PRIORITIES)).nullish(),
    assignee: z.string().nullish(),
    reporter: z.string().nullish(),
    labels: z.array(z.string()).nullish(),
    environment: z.string().nullish(),
    created_from: z.string().nullish(),
    created_to: z.string().nullish(),
    updated_from: z.string().nullish(),
    updated_to: z.string().nullish(),
    sort: z.enum(["updated", "created", "priority"]).nullish(),
    order: z.enum(["asc", "desc"]).nullish(),
    limit,
    offset: limit,
  }),
  list_people: z.strictObject({
    project: z.string().nullish(),
    query: z.string().nullish(),
  }),
  get_overview: empty,
  list_servers: empty,
  get_server: z.strictObject({ server: z.string() }),
  recent_activity: z.strictObject({ limit }),
} as const satisfies Record<DataToolName, z.ZodType>;

// --- helpers ----------------------------------------------------------------

const short = (sha: string | null | undefined) => sha?.slice(0, 10) ?? null;

const isRefusal = (error: unknown) =>
  error instanceof HTTPException &&
  (error.status === 404 || error.status === 403);

const envMeta = (env: EnvironmentListItem): ToolMeta => ({
  project: env.key,
  environment: envRef(env),
});

/**
 * The stored health of an environment, codes only (no pending or notification
 * internals, no user ids); null when it is not monitored. `failing` holds the
 * checks of the latest sweep that were not fine.
 */
function healthView(health: EnvironmentHealth | null | undefined) {
  if (!health) return null;
  return compact({
    status: health.status,
    since: health.since,
    checkedAt: health.checkedAt,
    failing: problemChecks(health.latest.checks).map((check) =>
      check.kind === "url"
        ? compact({
            kind: check.kind,
            code: check.code,
            httpStatus: check.httpStatus,
          })
        : { kind: check.kind, role: check.role, state: check.state }
    ),
    stoppedOnPurpose: stopMarkers(health).map(({ role, at }) => ({
      role,
      at,
    })),
  });
}

// --- tools ------------------------------------------------------------------

async function listEnvironmentsTool(
  ctx: DataContext,
  project: string | null | undefined
) {
  let envs = await ctx.data.environments();
  let meta: ToolMeta = {};
  let oneProject = false;
  if (project) {
    oneProject = true;
    const found = await projectByKey(ctx, project);
    if (typeof found === "string") {
      return fail(unknownProjectError(found, ctx.mode), { project: found });
    }
    envs = envs.filter((e) => e.projectId === found.id);
    meta = { project: found.key };
  }
  const sorted = [...envs].sort(
    (a, b) => a.key.localeCompare(b.key) || a.name.localeCompare(b.name)
  );
  const shown = sorted.slice(0, MAX_ENVIRONMENTS);
  const owners = await ctx.data.cores.ownerNames([
    ...new Set(shown.flatMap((e) => (e.ownerId ? [e.ownerId] : []))),
  ]);
  const projects = (await ctx.data.projects())
    .filter((p) => shown.some((e) => e.projectId === p.id))
    .map(projectRef);
  // One project's environments are few: each gets its last deploy and lock
  // from the Deploys page's cores. Across every project that would be a
  // query per environment, so the description points to a project instead.
  const deployState = oneProject
    ? await mapLimit(shown, ENVIRONMENT_STATE_CONCURRENCY, (e) =>
        environmentDeployState(ctx, e)
      )
    : [];
  return ok(
    compact({
      projects,
      environments: shown.map((e, i) => ({
        ...compact({
          ref: envRef(e),
          name: e.name,
          kind: e.kind,
          url: e.url,
          owner: ownerRef(e.ownerId, owners),
          ...deployState[i],
        }),
        // Kept as null (not dropped): "not monitored" is an answer.
        health: healthView(e.health),
      })),
      more: sorted.length > shown.length ? sorted.length - shown.length : null,
    }),
    meta
  );
}

/** An environment's newest deploy (any component) and its deploy lock. */
async function environmentDeployState(
  ctx: DataContext,
  env: EnvironmentListItem
): Promise<{
  lastDeploy?: Record<string, unknown>;
  lock?: Record<string, unknown>;
}> {
  const { scope } = ctx.viewer;
  try {
    const [targets, lock] = await Promise.all([
      ctx.data.cores.listDeployTargets(scope, env.id),
      ctx.data.cores.getDeployLockState(scope, env.id),
    ]);
    const last = targets
      .flatMap((t) => t.recentDeployments)
      .sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() ||
          b.id.localeCompare(a.id)
      )[0];
    return {
      ...(last
        ? {
            lastDeploy: compact({
              status: last.status,
              at: iso(last.createdAt),
              tag: last.tag,
            }),
          }
        : {}),
      lock: lock.lock
        ? compact({
            locked: true,
            // The name only (no profile link) keeps the overview small;
            // get_environment_status links the person.
            by: lock.lock.lockedBy?.name || null,
            reason: safeText(lock.lock.reason).text,
            expiresAt: iso(lock.lock.expiresAt),
          })
        : { locked: false },
    };
  } catch (error) {
    if (isRefusal(error)) return {};
    throw error;
  }
}

async function environmentStatusTool(ctx: DataContext, given: string) {
  const env = await environmentByRef(ctx, given);
  if (!env) return fail(unknownEnvironment(given.trim()));
  const meta = envMeta(env);
  const { scope } = ctx.viewer;
  try {
    const [services, running, lock, kpis] = await Promise.all([
      ctx.data.probe(env),
      ctx.data.cores.getEnvironmentRunning(scope, env.id),
      ctx.data.cores.getDeployLockState(scope, env.id),
      ctx.data.cores.getEnvironmentKpis(scope, env.id),
    ]);
    const lastRun = (entry: KpiEntry) =>
      entry ? { at: iso(entry.runAt), status: entry.status } : undefined;
    const data: EnvironmentStatus = {
      environment: envRef(env),
      name: env.name,
      checked: services !== null,
      ...(services === null ? { reason: "limit" as const } : { services }),
      running: running.items.map((item) =>
        compact({
          component: item.componentKey,
          tag: item.tag,
          commit: short(item.commitSha),
          deployed: item.deployed,
          deployedAt: iso(item.deployedAt),
        })
      ),
      ...(lock.lock
        ? {
            lock: compact({
              by: lock.lock.lockedBy?.name
                ? personRef(lock.lock.lockedBy)
                : null,
              reason: safeText(lock.lock.reason).text,
              expiresAt: iso(lock.lock.expiresAt),
            }),
          }
        : {}),
      ...(lock.heldCount > 0 ? { heldDeploys: lock.heldCount } : {}),
      lastBackup: lastRun(kpis.lastBackup),
      lastRestore: lastRun(kpis.lastRestore),
      lastMockTime: lastRun(kpis.lastMock),
    };
    // An empty list is an answer (no services registered), not missing data:
    // kept, unlike compact's other empty fields.
    const shown = {
      ...compact(data),
      ...(services ? { services } : {}),
      // The background check's last result, next to the live probe; null when
      // the environment is not monitored.
      storedHealth: healthView(env.health),
    };
    return ok(shown, { ...meta, checked: data.checked });
  } catch (error) {
    if (isRefusal(error)) return fail(unknownEnvironment(given.trim()));
    throw error;
  }
}

async function listDeploysTool(
  ctx: DataContext,
  given: string,
  rawLimit: number | null | undefined
) {
  const env = await environmentByRef(ctx, given);
  if (!env) return fail(unknownEnvironment(given.trim()));
  const meta = envMeta(env);
  const count = clamp(rawLimit, DEFAULT_LIST_LIMIT, DATA_LIST_LIMIT);
  let targets: Awaited<ReturnType<DataCores["listDeployTargets"]>>;
  try {
    targets = await ctx.data.cores.listDeployTargets(ctx.viewer.scope, env.id);
  } catch (error) {
    if (isRefusal(error)) return fail(unknownEnvironment(given.trim()));
    throw error;
  }
  const deploys = targets
    .flatMap((t) =>
      t.recentDeployments.map((d) => ({ component: t.componentKey, d }))
    )
    .sort(
      (a, b) =>
        b.d.createdAt.getTime() - a.d.createdAt.getTime() ||
        b.d.id.localeCompare(a.d.id)
    )
    .slice(0, count);
  return ok(
    {
      environment: envRef(env),
      components: targets.map((t) =>
        compact({
          component: t.componentKey,
          branch: t.sourceBranch,
          currentTag: t.currentTag,
          currentStatus: t.currentStatus,
          previousTag: t.previousTag,
          autoDeploy: t.autoDeploy || null,
        })
      ),
      deploys: deploys.map(({ component, d }) => deploySummary(component, d)),
    },
    meta
  );
}

type DeployEntry = Awaited<
  ReturnType<DataCores["listDeployTargets"]>
>[number]["recentDeployments"][number];

/**
 * Who started a deploy: a person link when a Menara user is known, else the
 * free-text trigger (a CI actor with no matching user) stays a string.
 */
function deployActor(d: DeployEntry) {
  if (d.userId && d.userName) {
    return personRef({ id: d.userId, name: d.userName });
  }
  if (d.autoUser) return personRef(d.autoUser);
  return d.userName ?? d.triggeredBy ?? null;
}

function ownerRef(ownerId: string | null, owners: Map<string, string>) {
  const name = ownerId ? owners.get(ownerId) : undefined;
  return ownerId && name ? personRef({ id: ownerId, name }) : null;
}

function deploySummary(component: string, d: DeployEntry) {
  const seconds =
    d.startedAt && d.finishedAt
      ? Math.round((d.finishedAt.getTime() - d.startedAt.getTime()) / 1000)
      : null;
  return compact({
    id: d.id,
    component,
    tag: d.tag,
    status: d.status,
    trigger: d.trigger,
    by: deployActor(d),
    at: iso(d.createdAt),
    durationSeconds: seconds,
    branch: d.build?.branch ?? null,
    commit: short(d.build?.commitSha),
  });
}

/** The last DEPLOY_LOG_LINES lines, each through the secret filter. */
export function deployLogTail(output: string): {
  log: string;
  truncated: boolean;
  redacted: number;
} {
  // The whole log is filtered before it is cut: a tail starting inside a
  // pasted key would otherwise lose the BEGIN line that marks the block.
  const lines = redactSecretLines(output.replace(/\n$/, "")).text.split("\n");
  const tail = lines.slice(-DEPLOY_LOG_LINES);
  const joined = tail.join("\n");
  // Cut from the start: the end of a log explains how it ended.
  const bytes = Buffer.from(joined, "utf8");
  const tooLong = bytes.byteLength > MAX_DEPLOY_LOG_BYTES;
  const log = tooLong
    ? new TextDecoder()
        .decode(bytes.subarray(bytes.byteLength - MAX_DEPLOY_LOG_BYTES))
        .replace(/^\uFFFD+/, "")
    : joined;
  return {
    log,
    truncated: lines.length > tail.length || tooLong,
    redacted: tail.filter((line) => line === REDACTED_LINE).length,
  };
}

/** "30m", "2h", "1d", "90s" as seconds; null when it is none of those. */
export function parseLogSince(raw: string): number | null {
  const match = /^(\d{1,5})\s*([smhd])$/i.exec(raw.trim());
  if (!match) return null;
  const unit = { s: 1, m: 60, h: 3600, d: 86400 }[
    (match[2] as string).toLowerCase() as "s" | "m" | "h" | "d"
  ];
  const seconds = Number(match[1]) * unit;
  return seconds >= 1 && seconds <= MAX_LOG_SINCE_SECONDS ? seconds : null;
}

/**
 * The last `lines` lines of a service log: no ANSI, secrets redacted, then
 * personal identifiers (emails, NIK, NPWP, phone and card numbers), then
 * byte-capped. `redacted` counts both.
 */
export function serviceLogTail(
  output: string,
  lines: number
): { log: string; truncated: boolean; redacted: number } {
  // The whole output is filtered before it is cut (a tail starting inside a
  // pasted key would lose the BEGIN line that marks the block).
  const clean = stripVTControlCharacters(output).replace(/\r/g, "");
  const filtered = redactSecretLines(clean.replace(/\n+$/, ""));
  const all = filtered.text.split("\n");
  const tail = all.slice(-lines);
  // Before the byte cut, so it never splits a value it would have caught.
  const pii = redactPii(tail.join("\n"));
  const joined = pii.text;
  const bytes = Buffer.from(joined, "utf8");
  const tooLong = bytes.byteLength > MAX_SERVICE_LOG_BYTES;
  const log = tooLong
    ? new TextDecoder()
        .decode(bytes.subarray(bytes.byteLength - MAX_SERVICE_LOG_BYTES))
        .replace(/^\uFFFD+/, "")
    : joined;
  return {
    log,
    truncated: all.length > tail.length || tooLong,
    redacted:
      tail.filter((line) => line === REDACTED_LINE).length + pii.redacted,
  };
}

async function getServiceLogsTool(
  ctx: DataContext,
  input: z.infer<typeof DATA_INPUTS.get_service_logs>
) {
  const env = await environmentByRef(ctx, input.environment);
  if (!env) return fail(unknownEnvironment(input.environment.trim()));
  const meta = envMeta(env);
  const role = SERVICE_ROLES.find((r) => r === input.role.trim().toLowerCase());
  if (!role) {
    return fail(
      `Unknown service ${input.role}. Use db, backend or frontend.`,
      meta
    );
  }
  if (!env.serviceRoles.includes(role)) {
    return fail(`${envRef(env)} has no ${role} service.`, meta);
  }
  let sinceSeconds: number | undefined;
  if (input.since?.trim()) {
    const parsed = parseLogSince(input.since);
    if (parsed === null) {
      return fail(
        'Invalid "since": use a number and s, m, h or d, e.g. "30m", at most 7d.',
        meta
      );
    }
    sinceSeconds = parsed;
  }
  const lines = clamp(
    input.lines,
    DEFAULT_SERVICE_LOG_LINES,
    SERVICE_LOG_LINES
  );
  let result: Awaited<ReturnType<DataCores["getServiceLogs"]>>;
  try {
    result = await ctx.data.cores.getServiceLogs(
      ctx.viewer.scope,
      env.id,
      role,
      { lines, sinceSeconds }
    );
  } catch (error) {
    if (isRefusal(error)) {
      const why =
        role === "db"
          ? "the Logs page is not open to this user for it, or it is a shared database container (its logs show other environments and are not available through the Assistant)"
          : "the Logs page is not open to this user for it";
      return fail(
        `You can't read the ${role} logs of ${envRef(env)}: ${why}. Say so; do not guess the logs.`,
        meta
      );
    }
    // The SSH error may echo the command or host details: not for the model.
    console.error("[assistant] service logs failed", error);
    return fail(
      `The ${role} logs of ${envRef(env)} could not be read from its server.`,
      meta
    );
  }
  if (!result.found) {
    return fail(`${envRef(env)} has no ${role} service.`, meta);
  }
  const tail = serviceLogTail(result.output, lines);
  return ok(
    compact({
      environment: envRef(env),
      role,
      lines: tail.log === "" ? 0 : tail.log.split("\n").length,
      since: sinceSeconds ? input.since?.trim() : null,
      log: tail.log === "" ? "(no log lines)" : tail.log,
      truncated: tail.truncated || null,
    }),
    withWithheld(meta, tail.redacted)
  );
}

async function getDeployTool(ctx: DataContext, rawId: string) {
  const id = rawId.trim();
  const { scope } = ctx.viewer;
  let deploy: Awaited<ReturnType<DataCores["getDeployment"]>>;
  try {
    deploy = await ctx.data.cores.getDeployment(scope, id);
  } catch (error) {
    if (isRefusal(error)) return fail(`Unknown deploy ${id}.`);
    throw error;
  }
  const env = (await ctx.data.environments()).find(
    (e) => e.id === deploy.environmentId
  );
  const meta: ToolMeta = env ? envMeta(env) : {};
  const run = deploy.runId
    ? await ctx.data.cores.getRunSnapshot(scope, deploy.runId)
    : null;
  const tail = run ? deployLogTail(run.output) : null;
  const error = safeText(run?.errorMessage, 2048);
  return ok(
    compact({
      ...deploySummary(deploy.componentKey, deploy),
      environment: env ? envRef(env) : null,
      error: error.text,
      log: tail?.log ?? null,
      logTruncated: tail?.truncated || null,
      // A run exists but its log is not readable for this user.
      logWithheld: deploy.runId !== null && run === null ? true : null,
    }),
    withWithheld(meta, (tail?.redacted ?? 0) + error.redacted)
  );
}

async function listBuildsTool(
  ctx: DataContext,
  given: string,
  rawLimit: number | null | undefined
) {
  const found = await projectByKey(ctx, given);
  if (typeof found === "string") {
    return fail(unknownProjectError(found, ctx.mode), { project: found });
  }
  const meta: ToolMeta = { project: found.key };
  let builds: Awaited<ReturnType<DataCores["listProjectBuilds"]>>;
  try {
    builds = await ctx.data.cores.listProjectBuilds(
      ctx.viewer.scope,
      found.id,
      clamp(rawLimit, DEFAULT_LIST_LIMIT, DATA_LIST_LIMIT)
    );
  } catch (error) {
    if (isRefusal(error)) {
      return fail(unknownProjectError(found.key, ctx.mode), meta);
    }
    throw error;
  }
  let withheld = 0;
  const data = builds.slice(0, DATA_LIST_LIMIT).map((b) => {
    const message = safeText(b.commitMessage, 160);
    withheld += message.redacted;
    return compact({
      component: b.componentKey,
      branch: b.branch,
      tag: b.tag,
      commit: short(b.commitSha),
      at: iso(b.receivedAt),
      by: b.pushedBy ?? b.commitAuthorEmail,
      message: message.text,
    });
  });
  return ok({ project: found.key, builds: data }, withWithheld(meta, withheld));
}

async function listPeopleTool(
  ctx: DataContext,
  project: string | null | undefined,
  query: string | null | undefined
) {
  let projectId: string | undefined;
  let meta: ToolMeta = {};
  if (project) {
    const found = await projectByKey(ctx, project);
    if (typeof found === "string") {
      return fail(unknownProjectError(found, ctx.mode), { project: found });
    }
    projectId = found.id;
    meta = { project: found.key };
  }
  let people: Awaited<ReturnType<DataCores["listPeople"]>>;
  try {
    people = await ctx.data.cores.listPeople(ctx.viewer.scope, projectId);
  } catch (error) {
    if (isRefusal(error) && meta.project) {
      return fail(unknownProjectError(meta.project, ctx.mode), meta);
    }
    throw error;
  }
  const projectOf = new Map(
    (await ctx.data.projects()).map((p) => [p.id, projectRef(p)] as const)
  );
  const matching = query?.trim()
    ? people.filter((p) => personMatchesQuery(p, query))
    : people;
  const shown = matching.slice(0, MAX_PEOPLE);
  // Each project's key, name and url once at the top; a person lists keys.
  const referenced = new Map<string, ReturnType<typeof projectRef>>();
  const keysOf = (ids: string[]) =>
    ids.flatMap((id) => {
      const ref = projectOf.get(id);
      if (!ref) return [];
      referenced.set(ref.key, ref);
      return [ref.key];
    });
  const shownPeople = shown.map((p) =>
    compact({
      ...personRef(p),
      callName: callName(p) === p.name ? null : callName(p),
      email: p.email,
      title: p.title,
      role: p.role,
      projects: keysOf(p.projectIds),
      deactivated: p.deactivated || null,
    })
  );
  return ok(
    compact({
      people: shownPeople,
      projects: [...referenced.values()],
      more:
        matching.length > shown.length ? matching.length - shown.length : null,
    }),
    meta
  );
}

async function getOverviewTool(ctx: DataContext) {
  const { viewer, data } = ctx;
  const now = new Date();
  const since = zonedDayStart(zonedToday(now, data.timeZone), data.timeZone);
  const [projects, envs, counts, activityToday] = await Promise.all([
    data.projects(),
    data.environments(),
    data.cores.countIssuesByProject(viewer.scope, since),
    dataToolOffered(viewer, "recent_activity")
      ? data.cores.countActivitySince(viewer.scope, since)
      : Promise.resolve(null),
  ]);
  const visible = new Set(projects.map((p) => p.id));
  const latest = new Map<string, number>();
  for (const c of counts) {
    if (!visible.has(c.projectId)) continue;
    latest.set(
      c.projectId,
      Math.max(latest.get(c.projectId) ?? 0, c.lastUpdatedAt.getTime())
    );
  }
  const ranked = [...projects].sort(
    (a, b) =>
      (latest.get(b.id) ?? 0) - (latest.get(a.id) ?? 0) ||
      a.key.localeCompare(b.key)
  );
  const shown = ranked.slice(0, OVERVIEW_PROJECT_LIMIT);
  const entries = await mapLimit(shown, 1, async (p) => {
    const projectEnvs = envs
      .filter((e) => e.projectId === p.id)
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, OVERVIEW_ENVIRONMENTS_PER_PROJECT);
    const states = await mapLimit(
      projectEnvs,
      ENVIRONMENT_STATE_CONCURRENCY,
      (e) => environmentDeployState(ctx, e)
    );
    const mine = counts.filter((c) => c.projectId === p.id);
    const open = (status: string) =>
      mine.find((c) => c.status === status)?.count ?? 0;
    return {
      ...projectRef(p),
      environments: projectEnvs.map((e, i) => {
        const last = states[i]?.lastDeploy;
        const status = last?.status;
        return {
          ref: envRef(e),
          name: e.name,
          lastDeploy: last ?? null,
          deploying: status === "queued" || status === "running",
          failed: status === "failed",
        };
      }),
      issues: {
        open: open("open"),
        in_progress: open("in_progress"),
        updatedToday: mine.reduce((sum, c) => sum + c.updatedSince, 0),
      },
    };
  });
  return ok(
    compact({
      projects: entries,
      more: ranked.length > shown.length ? ranked.length - shown.length : null,
      activityToday,
    })
  );
}

async function listServersTool(ctx: DataContext) {
  const servers = await ctx.data.cores.getServers(ctx.viewer.scope);
  const shown = servers.slice(0, MAX_SERVERS);
  return ok(
    compact({
      servers: shown.map((s) =>
        compact({
          name: s.name,
          host: s.host,
          placement: s.placement,
          infraOnly: s.infraOnly || null,
        })
      ),
      more:
        servers.length > shown.length ? servers.length - shown.length : null,
    })
  );
}

async function getServerTool(ctx: DataContext, given: string) {
  const server = await ctx.data.cores.getServer(ctx.viewer.scope, given);
  if (!server)
    return fail(`Unknown server ${given.trim()}. Call list_servers.`);
  const gib = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10;
  const preflight = server.preflight;
  return ok(
    compact({
      name: server.name,
      host: server.host,
      username: server.username,
      auth: server.auth,
      placement: server.placement,
      infraOnly: server.infraOnly || null,
      scannedAt: iso(server.preflightAt),
      runtime: preflight ? compact(preflight.runtime) : null,
      disk: preflight?.disk.map((d) => ({
        mount: d.mount,
        freeGiB: gib(d.freeBytes),
        totalGiB: gib(d.totalBytes),
      })),
    })
  );
}

async function recentActivityTool(
  ctx: DataContext,
  rawLimit: number | null | undefined
) {
  const rows = await ctx.data.cores.listActivity(
    ctx.viewer.scope,
    clamp(rawLimit, DEFAULT_ACTIVITY_LIMIT, ACTIVITY_LIMIT)
  );
  let withheld = 0;
  const entries = rows.slice(0, ACTIVITY_LIMIT).map((r) => {
    const details = Object.fromEntries(
      Object.entries(r.data ?? {}).map(([k, v]) => {
        if (typeof v === "number" || typeof v === "boolean" || v === null) {
          return [k, v];
        }
        // Nested values are sent as JSON text, filtered and capped too.
        const safe = safeText(typeof v === "string" ? v : JSON.stringify(v));
        withheld += safe.redacted;
        return [k, safe.text];
      })
    );
    return compact({
      action: r.action,
      by:
        r.actorId && r.actorName
          ? personRef({ id: r.actorId, name: r.actorName })
          : r.actorName,
      at: iso(r.createdAt),
      details: Object.keys(details).length > 0 ? details : null,
    });
  });
  return ok({ entries }, withWithheld({}, withheld));
}

/** Runs a validated data tool call for one viewer. */
export async function runDataTool(
  name: DataToolName,
  data: unknown,
  ctx: DataContext
): Promise<ToolResult<unknown>> {
  switch (name) {
    case "list_environments": {
      const i = data as z.infer<typeof DATA_INPUTS.list_environments>;
      return listEnvironmentsTool(ctx, i.project);
    }
    case "get_environment_status": {
      const i = data as z.infer<typeof DATA_INPUTS.get_environment_status>;
      return environmentStatusTool(ctx, i.environment);
    }
    case "list_deploys": {
      const i = data as z.infer<typeof DATA_INPUTS.list_deploys>;
      return listDeploysTool(ctx, i.environment, i.limit);
    }
    case "get_service_logs":
      return getServiceLogsTool(
        ctx,
        data as z.infer<typeof DATA_INPUTS.get_service_logs>
      );
    case "get_deploy": {
      const i = data as z.infer<typeof DATA_INPUTS.get_deploy>;
      return getDeployTool(ctx, i.id);
    }
    case "list_builds": {
      const i = data as z.infer<typeof DATA_INPUTS.list_builds>;
      return listBuildsTool(ctx, i.project, i.limit);
    }
    case "list_issues":
      return listIssuesTool(
        ctx,
        data as z.infer<typeof DATA_INPUTS.list_issues>
      );
    case "list_people": {
      const i = data as z.infer<typeof DATA_INPUTS.list_people>;
      return listPeopleTool(ctx, i.project, i.query);
    }
    case "get_overview":
      return getOverviewTool(ctx);
    case "list_servers":
      return listServersTool(ctx);
    case "get_server": {
      const i = data as z.infer<typeof DATA_INPUTS.get_server>;
      return getServerTool(ctx, i.server);
    }
    case "recent_activity": {
      const i = data as z.infer<typeof DATA_INPUTS.recent_activity>;
      return recentActivityTool(ctx, i.limit);
    }
  }
}
