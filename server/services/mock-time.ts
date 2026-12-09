import {
  type AccessScope,
  accessScopeFromSession,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { db } from "@/lib/db";
import { type EnvironmentWithServers, runs } from "@/lib/db/schema";
import { loadEnvironmentWithServers } from "@/lib/environments";
import { describeFetchError } from "@/lib/fetch-error";
import { formatAuditInstant } from "@/lib/format-date";
import type { ProjectPermissions } from "@/lib/permissions";
import { enqueue } from "@/lib/queue";
import { createRun } from "@/lib/run-progress";
import { backendService } from "@/lib/services";
import { executeRemoteCommand } from "@/lib/ssh";
import { sshTarget } from "@/lib/ssh-connect";
import { APP_TIMEZONE } from "@/lib/timezone";
import {
  isoDateTimeSchema,
  isoDurationSchema,
  uuidSchema,
} from "@/lib/validation";
import { CodedHTTPException, notFound } from "@/server/errors";
import { requireBackendService } from "@/server/services/backend-guard";

// Run descriptions are read in the audit log, so instants go in as
// `yyyy-MM-dd HH:mm <zone>` in the app zone rather than raw ISO strings.
function describeInstant(iso: string): string {
  return formatAuditInstant(new Date(iso), APP_TIMEZONE);
}

export type ClockState = {
  now: string;
  mocked: boolean;
  frozen: boolean;
};

// Why an action failed, set where it happens (never read back from the
// message text, which the UI shows as is). `failure` is not enumerable, so the
// session routes answer with the same `{ success, error }` JSON as before.
type Failure =
  | { kind: "invalid"; field: string }
  | { kind: "unreachable" }
  | { kind: "rejected" }
  | { kind: "internal"; cause: unknown };

export type LegacyResult =
  | { success: true; mode: "legacy"; runId: string }
  | { success: false; mode: "legacy"; error: string; failure?: Failure };

export type ApiResult<T = ClockState> =
  | { success: true; data: T }
  | { success: false; error: string; failure?: Failure };

function failed(
  error: string,
  failure: Failure
): { success: false; error: string; failure?: Failure } {
  const result = { success: false as const, error };
  Object.defineProperty(result, "failure", { value: failure });
  return result;
}

function failedLegacy(
  error: string,
  failure: Failure
): Extract<LegacyResult, { success: false }> {
  const result = { success: false as const, mode: "legacy" as const, error };
  Object.defineProperty(result, "failure", { value: failure });
  return result;
}

// 30s leaves headroom for endpoints that do non-trivial work on receiving the
// new time (e.g. restarting workers). The previous 5s timed out under normal
// load even when the underlying request would have succeeded.
const API_TIMEOUT_MS = 30_000;

// Validate + auth + load the environment for a mock-time action in one place. The
// API URL/key come from the loaded (trusted) DB record, never the client — so
// the server-side `fetch` below can't be redirected to an attacker URL (SSRF).
// Mock time acts on the backend (its clock API, or its server's clock), so an
// environment without a backend service is refused here with the coded 409
// `noBackendService`; past this check every helper may read backendService().
async function requireEnvironment(
  scope: AccessScope,
  environmentId: string,
  // Mutating clock actions pass { clock: ["control"] }; the read path defaults
  // to project:read.
  perms: ProjectPermissions = { project: ["read"] }
): Promise<
  | { ok: true; environment: EnvironmentWithServers; userId: string }
  | { ok: false; error: string }
> {
  if (!uuidSchema.safeParse(environmentId).success) {
    return { ok: false, error: "Invalid environment id" };
  }
  await requireProjectPermissionIn(scope, { environmentId }, perms);
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) return { ok: false, error: "Environment not found" };
  await requireBackendService(environment);
  return { ok: true, environment, userId: scope.userId };
}

// Parses RFC 7807 problem+json bodies returned by the clock API. Falls back to
// status text when the body is missing or non-JSON.
async function describeHttpError(response: Response): Promise<string> {
  const statusLine = `${response.status} ${response.statusText}`.trim();
  try {
    const body = (await response.json()) as {
      title?: string;
      detail?: string;
    };
    const parts = [body.title, body.detail].filter(Boolean);
    if (parts.length > 0) return `${statusLine} — ${parts.join(": ")}`;
  } catch {
    // ignore
  }
  return statusLine;
}

function clockUrl(environment: EnvironmentWithServers): string | null {
  const url = backendService(environment).mockTimeApiUrl?.trim();
  return url ? url.replace(/\/+$/, "") : null;
}

function isClockState(value: unknown): value is ClockState {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.now === "string" &&
    typeof v.mocked === "boolean" &&
    typeof v.frozen === "boolean"
  );
}

type ClockRequest = {
  method: "GET" | "POST" | "DELETE";
  path?: string;
  body?: unknown;
};

async function clockFetch(
  environment: EnvironmentWithServers,
  req: ClockRequest
): Promise<Response> {
  const base = clockUrl(environment);
  if (!base) throw new Error("Environment has no mock-time API URL configured");
  const url = req.path ? `${base}${req.path}` : base;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const apiKey = backendService(environment).mockTimeApiKey?.trim();
  if (apiKey) headers["X-Api-Key"] = apiKey;
  const init: RequestInit = {
    method: req.method,
    headers,
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  };
  if (req.body !== undefined) init.body = JSON.stringify(req.body);
  return fetch(url, init);
}

async function recordAudit(
  environment: EnvironmentWithServers,
  userId: string,
  runAt: Date,
  description: string,
  status: "success" | "failed",
  errorMessage?: string
) {
  try {
    await db.insert(runs).values({
      environmentId: environment.id,
      userId,
      description,
      kind: "mock_time",
      status,
      runAt,
      completedAt: new Date(),
      errorMessage: errorMessage ?? null,
    });
  } catch (err) {
    console.error("mock-time: failed to record audit run", err);
  }
}

// Mock-time rows never carry the clock API key or SSH details.
async function recordClockActivity(
  environment: EnvironmentWithServers,
  userId: string,
  action: "travelled" | "frozen" | "advanced" | "reset",
  data: Record<string, string>,
  runId?: string,
  via?: WriteVia
) {
  await recordActivity({
    actorId: userId,
    action: `mockTime.${action}`,
    entityType: "environment",
    entityId: environment.id,
    data: {
      environment: environment.name,
      ...data,
      ...(runId && { runId }),
      ...viaActivityData(via),
    },
  });
}

async function callMutating(
  environment: EnvironmentWithServers,
  userId: string,
  req: ClockRequest,
  auditDescription: string,
  parseBody: boolean
): Promise<ApiResult<ClockState | null>> {
  const runAt = new Date();
  let response: Response;
  try {
    response = await clockFetch(environment, req);
  } catch (err) {
    const error = describeFetchError(err);
    await recordAudit(
      environment,
      userId,
      runAt,
      auditDescription,
      "failed",
      error
    );
    return failed(error, { kind: "unreachable" });
  }
  if (!response.ok) {
    const error = await describeHttpError(response);
    await recordAudit(
      environment,
      userId,
      runAt,
      auditDescription,
      "failed",
      error
    );
    return failed(error, { kind: "rejected" });
  }

  let data: ClockState | null = null;
  if (parseBody) {
    try {
      const parsed = await response.json();
      if (!isClockState(parsed)) {
        const error = "Unexpected response shape from clock API";
        await recordAudit(
          environment,
          userId,
          runAt,
          auditDescription,
          "failed",
          error
        );
        return failed(error, { kind: "rejected" });
      }
      data = parsed;
    } catch (err) {
      const error = `Invalid JSON from clock API: ${describeFetchError(err)}`;
      await recordAudit(
        environment,
        userId,
        runAt,
        auditDescription,
        "failed",
        error
      );
      return failed(error, { kind: "rejected" });
    }
  }

  await recordAudit(environment, userId, runAt, auditDescription, "success");
  return { success: true, data };
}

async function getClockStateIn(
  scope: AccessScope,
  environmentId: string
): Promise<ApiResult<ClockState>> {
  const ctx = await requireEnvironment(scope, environmentId);
  if (!ctx.ok)
    return failed(ctx.error, { kind: "invalid", field: "environmentId" });
  let response: Response;
  try {
    response = await clockFetch(ctx.environment, { method: "GET" });
  } catch (err) {
    return failed(describeFetchError(err), { kind: "unreachable" });
  }
  if (!response.ok) {
    return failed(await describeHttpError(response), { kind: "rejected" });
  }
  try {
    const parsed = await response.json();
    if (!isClockState(parsed)) {
      return failed("Unexpected response shape from clock API", {
        kind: "rejected",
      });
    }
    return { success: true, data: parsed };
  } catch (err) {
    return failed(`Invalid JSON from clock API: ${describeFetchError(err)}`, {
      kind: "rejected",
    });
  }
}

async function travelClockIn(
  scope: AccessScope,
  environmentId: string,
  target: string,
  via?: WriteVia
): Promise<ApiResult<ClockState>> {
  const ctx = await requireEnvironment(scope, environmentId, {
    clock: ["control"],
  });
  if (!ctx.ok)
    return failed(ctx.error, { kind: "invalid", field: "environmentId" });
  if (!isoDateTimeSchema.safeParse(target).success) {
    return failed("Invalid target timestamp", { kind: "invalid", field: "to" });
  }
  const result = await callMutating(
    ctx.environment,
    ctx.userId,
    { method: "POST", path: "/travel", body: { target } },
    `Mock time: travel to ${describeInstant(target)}`,
    true
  );
  if (!result.success) return result;
  await recordClockActivity(
    ctx.environment,
    ctx.userId,
    "travelled",
    { target },
    undefined,
    via
  );
  return { success: true, data: result.data as ClockState };
}

async function freezeClockIn(
  scope: AccessScope,
  environmentId: string,
  at: string | null,
  via?: WriteVia
): Promise<ApiResult<ClockState>> {
  const ctx = await requireEnvironment(scope, environmentId, {
    clock: ["control"],
  });
  if (!ctx.ok)
    return failed(ctx.error, { kind: "invalid", field: "environmentId" });
  if (at !== null && !isoDateTimeSchema.safeParse(at).success) {
    return failed("Invalid freeze timestamp", { kind: "invalid", field: "at" });
  }
  const body = at ? { at } : undefined;
  const description = at
    ? `Mock time: freeze at ${describeInstant(at)}`
    : "Mock time: freeze at current time";
  const result = await callMutating(
    ctx.environment,
    ctx.userId,
    { method: "POST", path: "/freeze", body },
    description,
    true
  );
  if (!result.success) return result;
  await recordClockActivity(
    ctx.environment,
    ctx.userId,
    "frozen",
    { at: at ?? "now" },
    undefined,
    via
  );
  return { success: true, data: result.data as ClockState };
}

async function advanceClockIn(
  scope: AccessScope,
  environmentId: string,
  duration: string,
  via?: WriteVia
): Promise<ApiResult<ClockState>> {
  const ctx = await requireEnvironment(scope, environmentId, {
    clock: ["control"],
  });
  if (!ctx.ok)
    return failed(ctx.error, { kind: "invalid", field: "environmentId" });
  if (!isoDurationSchema.safeParse(duration).success) {
    return failed("Invalid duration", { kind: "invalid", field: "by" });
  }
  const result = await callMutating(
    ctx.environment,
    ctx.userId,
    { method: "POST", path: "/advance", body: { duration } },
    `Mock time: advance by ${duration}`,
    true
  );
  if (!result.success) return result;
  await recordClockActivity(
    ctx.environment,
    ctx.userId,
    "advanced",
    { duration },
    undefined,
    via
  );
  return { success: true, data: result.data as ClockState };
}

async function resetClockIn(
  scope: AccessScope,
  environmentId: string,
  via?: WriteVia
): Promise<ApiResult<null>> {
  const ctx = await requireEnvironment(scope, environmentId, {
    clock: ["control"],
  });
  if (!ctx.ok)
    return failed(ctx.error, { kind: "invalid", field: "environmentId" });
  // DELETE /clock returns 204 No Content — don't try to parse a body.
  const result = await callMutating(
    ctx.environment,
    ctx.userId,
    { method: "DELETE" },
    "Mock time: reset to real time",
    false
  );
  if (!result.success) return result;
  await recordClockActivity(
    ctx.environment,
    ctx.userId,
    "reset",
    {},
    undefined,
    via
  );
  return { success: true, data: null };
}

async function mockProjectTimeLegacyIn(
  scope: AccessScope,
  environmentId: string,
  mockedAt: string,
  via?: WriteVia
): Promise<LegacyResult> {
  const ctx = await requireEnvironment(scope, environmentId, {
    clock: ["control"],
  });
  if (!ctx.ok)
    return failedLegacy(ctx.error, { kind: "invalid", field: "environmentId" });
  if (!isoDateTimeSchema.safeParse(mockedAt).success) {
    return failedLegacy("Invalid timestamp", { kind: "invalid", field: "to" });
  }
  try {
    const runId = await createRun({
      environmentId: ctx.environment.id,
      userId: ctx.userId,
      description: `Mock time to ${describeInstant(mockedAt)} (legacy)`,
      kind: "mock_time",
    });
    await enqueue("environment/mock-time.legacy", {
      environmentId: ctx.environment.id,
      mockedAt,
      runId,
    });
    await recordClockActivity(
      ctx.environment,
      ctx.userId,
      "travelled",
      { target: mockedAt, legacy: "true" },
      runId,
      via
    );
    return { success: true, mode: "legacy", runId };
  } catch (error) {
    return failedLegacy(describeFetchError(error), {
      kind: "internal",
      cause: error,
    });
  }
}

function legacyCredentials(environment: EnvironmentWithServers) {
  const backendSvc = backendService(environment);
  return sshTarget(backendSvc.server);
}

// Parse the ISO 8601 duration subset the UI emits: optional `-`, P[n]D, then
// optional T[n]H[n]M[n]S. Returns the duration in milliseconds, or null if the
// string doesn't match.
function parseIsoDurationMs(duration: string): number | null {
  const match = duration.match(
    /^(-?)P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/
  );
  if (!match) return null;
  const [, sign, d, h, m, s] = match;
  if (!d && !h && !m && !s) return null;
  const totalSeconds =
    Number(d ?? 0) * 86400 +
    Number(h ?? 0) * 3600 +
    Number(m ?? 0) * 60 +
    Number(s ?? 0);
  const ms = totalSeconds * 1000;
  return sign === "-" ? -ms : ms;
}

// Best-effort drift threshold: a remote clock that disagrees with Menara's
// wall clock by more than this is assumed to have been previously mocked.
// Legitimate NTP-synced hosts should drift by milliseconds; 5 minutes is well
// above that.
const LEGACY_MOCK_DRIFT_THRESHOLD_MS = 5 * 60 * 1000;

async function getClockStateLegacyIn(
  scope: AccessScope,
  environmentId: string
): Promise<ApiResult<ClockState>> {
  const ctx = await requireEnvironment(scope, environmentId);
  if (!ctx.ok)
    return failed(ctx.error, { kind: "invalid", field: "environmentId" });
  try {
    const stdout = await executeRemoteCommand(
      legacyCredentials(ctx.environment),
      "date -u +%Y-%m-%dT%H:%M:%SZ"
    );
    const now = stdout.trim();
    const remoteMs = new Date(now).getTime();
    if (Number.isNaN(remoteMs)) {
      return failed(`Invalid date output from server: ${now}`, {
        kind: "rejected",
      });
    }
    const drift = Math.abs(Date.now() - remoteMs);
    return {
      success: true,
      data: {
        now,
        mocked: drift > LEGACY_MOCK_DRIFT_THRESHOLD_MS,
        frozen: false,
      },
    };
  } catch (err) {
    return failed(describeFetchError(err), { kind: "unreachable" });
  }
}

async function advanceClockLegacyIn(
  scope: AccessScope,
  environmentId: string,
  duration: string,
  via?: WriteVia
): Promise<LegacyResult> {
  const ctx = await requireEnvironment(scope, environmentId, {
    clock: ["control"],
  });
  if (!ctx.ok)
    return failedLegacy(ctx.error, { kind: "invalid", field: "environmentId" });
  const offsetMs = parseIsoDurationMs(duration);
  if (offsetMs === null) {
    return failedLegacy(`Invalid duration: ${duration}`, {
      kind: "invalid",
      field: "by",
    });
  }
  // Anchor on the backend server's *current* clock so an advance applied to an
  // already-mocked time shifts from there, not from Menara's wall clock.
  // Falls back to Menara time if the read fails — surface as audit failure.
  let baseMs: number;
  try {
    const stdout = await executeRemoteCommand(
      legacyCredentials(ctx.environment),
      "date -u +%Y-%m-%dT%H:%M:%SZ"
    );
    const parsed = new Date(stdout.trim()).getTime();
    baseMs = Number.isNaN(parsed) ? Date.now() : parsed;
  } catch (err) {
    return failedLegacy(describeFetchError(err), { kind: "unreachable" });
  }
  const targetIso = new Date(baseMs + offsetMs).toISOString();
  try {
    const runId = await createRun({
      environmentId: ctx.environment.id,
      userId: ctx.userId,
      description: `Advance clock by ${duration} → ${describeInstant(targetIso)} (legacy)`,
      kind: "mock_time",
    });
    await enqueue("environment/mock-time.legacy", {
      environmentId: ctx.environment.id,
      mockedAt: targetIso,
      runId,
    });
    await recordClockActivity(
      ctx.environment,
      ctx.userId,
      "advanced",
      { duration, target: targetIso, legacy: "true" },
      runId,
      via
    );
    return { success: true, mode: "legacy", runId };
  } catch (err) {
    return failedLegacy(describeFetchError(err), {
      kind: "internal",
      cause: err,
    });
  }
}

async function resetClockLegacyIn(
  scope: AccessScope,
  environmentId: string,
  via?: WriteVia
): Promise<LegacyResult> {
  const ctx = await requireEnvironment(scope, environmentId, {
    clock: ["control"],
  });
  if (!ctx.ok)
    return failedLegacy(ctx.error, { kind: "invalid", field: "environmentId" });
  try {
    const runId = await createRun({
      environmentId: ctx.environment.id,
      userId: ctx.userId,
      description: "Reset clock to real time (legacy)",
      kind: "mock_time",
    });
    await enqueue("environment/mock-time.reset-legacy", {
      environmentId: ctx.environment.id,
      runId,
    });
    await recordClockActivity(
      ctx.environment,
      ctx.userId,
      "reset",
      { legacy: "true" },
      runId,
      via
    );
    return { success: true, mode: "legacy", runId };
  } catch (err) {
    return failedLegacy(describeFetchError(err), {
      kind: "internal",
      cause: err,
    });
  }
}

// The session actions behind the mock-time UI: each reads the caller's scope
// and runs the shared core, so a request and an MCP tool decide alike.

export async function getClockState(
  environmentId: string
): Promise<ApiResult<ClockState>> {
  return getClockStateIn(await accessScopeFromSession(), environmentId);
}

export async function travelClock(
  environmentId: string,
  target: string
): Promise<ApiResult<ClockState>> {
  return travelClockIn(await accessScopeFromSession(), environmentId, target);
}

export async function freezeClock(
  environmentId: string,
  at: string | null
): Promise<ApiResult<ClockState>> {
  return freezeClockIn(await accessScopeFromSession(), environmentId, at);
}

export async function advanceClock(
  environmentId: string,
  duration: string
): Promise<ApiResult<ClockState>> {
  return advanceClockIn(
    await accessScopeFromSession(),
    environmentId,
    duration
  );
}

export async function resetClock(
  environmentId: string
): Promise<ApiResult<null>> {
  return resetClockIn(await accessScopeFromSession(), environmentId);
}

export async function mockProjectTimeLegacy(
  environmentId: string,
  mockedAt: string
): Promise<LegacyResult> {
  return mockProjectTimeLegacyIn(
    await accessScopeFromSession(),
    environmentId,
    mockedAt
  );
}

export async function getClockStateLegacy(
  environmentId: string
): Promise<ApiResult<ClockState>> {
  return getClockStateLegacyIn(await accessScopeFromSession(), environmentId);
}

export async function advanceClockLegacy(
  environmentId: string,
  duration: string
): Promise<LegacyResult> {
  return advanceClockLegacyIn(
    await accessScopeFromSession(),
    environmentId,
    duration
  );
}

export async function resetClockLegacy(
  environmentId: string
): Promise<LegacyResult> {
  return resetClockLegacyIn(await accessScopeFromSession(), environmentId);
}

export type MockTimeChange =
  | { action: "travel"; to: string }
  | { action: "freeze" }
  | { action: "advance"; by: string }
  | { action: "reset" };

export type MockTimeOutcome =
  | { mode: "native"; clock: ClockState }
  | { mode: "legacy"; runId: string };

/**
 * Changes an environment's mock time for a scope (an MCP token's). Native or
 * legacy is chosen as the mock-time page does: an environment with a clock
 * API URL is native, one without is legacy (the backend server's own clock,
 * changed by a queued run). `by` is an ISO-8601 duration, the form both
 * paths take. Legacy has no freeze (409 `mockTimeFreezeUnsupported`).
 */
export async function setMockTimeFor(
  scope: AccessScope,
  environmentId: string,
  change: MockTimeChange,
  via?: WriteVia
): Promise<MockTimeOutcome> {
  const ctx = await requireEnvironment(scope, environmentId, {
    clock: ["control"],
  });
  if (!ctx.ok) {
    if (ctx.error === "Environment not found") notFound();
    throw mockTimeFailure(ctx.error, {
      kind: "invalid",
      field: "environmentId",
    });
  }
  const legacy = clockUrl(ctx.environment) === null;

  if (legacy) {
    if (change.action === "freeze") {
      throw new CodedHTTPException(
        409,
        "mockTimeFreezeUnsupported",
        "This environment has no clock API, so its clock cannot be frozen. Travel, advance or reset it instead."
      );
    }
    const result =
      change.action === "travel"
        ? await mockProjectTimeLegacyIn(scope, environmentId, change.to, via)
        : change.action === "advance"
          ? await advanceClockLegacyIn(scope, environmentId, change.by, via)
          : await resetClockLegacyIn(scope, environmentId, via);
    if (!result.success) throw mockTimeFailure(result.error, result.failure);
    return { mode: "legacy", runId: result.runId };
  }

  if (change.action === "reset") {
    const result = await resetClockIn(scope, environmentId, via);
    if (!result.success) throw mockTimeFailure(result.error, result.failure);
    // Reset hands the clock back to real time; the API answers 204.
    return {
      mode: "native",
      clock: { now: new Date().toISOString(), mocked: false, frozen: false },
    };
  }
  const result =
    change.action === "travel"
      ? await travelClockIn(scope, environmentId, change.to, via)
      : change.action === "advance"
        ? await advanceClockIn(scope, environmentId, change.by, via)
        : await freezeClockIn(scope, environmentId, null, via);
  if (!result.success) throw mockTimeFailure(result.error, result.failure);
  return { mode: "native", clock: result.data };
}

/**
 * An environment's mock clock for a scope (an agent's), as the mock-time
 * page reads it: through the clock API when the environment has one
 * (native), else from the backend server's own clock (legacy, over SSH).
 * Needs project:read; a failed read is coded as a change's is.
 */
export async function getMockTimeFor(
  scope: AccessScope,
  environmentId: string
): Promise<{ mode: "native" | "legacy"; clock: ClockState }> {
  const ctx = await requireEnvironment(scope, environmentId);
  if (!ctx.ok) {
    if (ctx.error === "Environment not found") notFound();
    throw mockTimeFailure(ctx.error, {
      kind: "invalid",
      field: "environmentId",
    });
  }
  const legacy = clockUrl(ctx.environment) === null;
  const result = legacy
    ? await getClockStateLegacyIn(scope, environmentId)
    : await getClockStateIn(scope, environmentId);
  if (!result.success) throw mockTimeFailure(result.error, result.failure);
  return { mode: legacy ? "legacy" : "native", clock: result.data };
}

// A refused input is a 400 and an unreachable or refusing clock a 502, each
// with its code; an internal fault (run, queue, database) is not the caller's
// or the clock's and propagates as it was thrown.
function mockTimeFailure(error: string, failure?: Failure): Error {
  switch (failure?.kind) {
    case "invalid":
      return new CodedHTTPException(400, "mockTimeInvalidInput", error, {
        field: failure.field,
      });
    case "unreachable":
    case "rejected":
      return new CodedHTTPException(502, "mockTimeClockFailed", error, {
        reason: failure.kind,
      });
    case "internal":
      return failure.cause instanceof Error
        ? failure.cause
        : new Error(error, { cause: failure.cause });
    default:
      return new Error(error);
  }
}
