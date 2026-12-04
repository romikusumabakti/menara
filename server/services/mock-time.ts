import { HTTPException } from "hono/http-exception";
import {
  type AccessScope,
  accessScopeFromSession,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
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
import { CodedHTTPException } from "@/server/errors";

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

export type LegacyResult =
  | { success: true; mode: "legacy"; runId: string }
  | { success: false; mode: "legacy"; error: string };

export type ApiResult<T = ClockState> =
  | { success: true; data: T }
  | { success: false; error: string };

// 30s leaves headroom for endpoints that do non-trivial work on receiving the
// new time (e.g. restarting workers). The previous 5s timed out under normal
// load even when the underlying request would have succeeded.
const API_TIMEOUT_MS = 30_000;

// Validate + auth + load the environment for a mock-time action in one place. The
// API URL/key come from the loaded (trusted) DB record, never the client — so
// the server-side `fetch` below can't be redirected to an attacker URL (SSRF).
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
      ...(via && { viaClient: via.client, viaClientId: via.clientId }),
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
    return { success: false, error };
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
    return { success: false, error };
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
        return { success: false, error };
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
      return { success: false, error };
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
  if (!ctx.ok) return { success: false, error: ctx.error };
  let response: Response;
  try {
    response = await clockFetch(ctx.environment, { method: "GET" });
  } catch (err) {
    return { success: false, error: describeFetchError(err) };
  }
  if (!response.ok) {
    return { success: false, error: await describeHttpError(response) };
  }
  try {
    const parsed = await response.json();
    if (!isClockState(parsed)) {
      return {
        success: false,
        error: "Unexpected response shape from clock API",
      };
    }
    return { success: true, data: parsed };
  } catch (err) {
    return {
      success: false,
      error: `Invalid JSON from clock API: ${describeFetchError(err)}`,
    };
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
  if (!ctx.ok) return { success: false, error: ctx.error };
  if (!isoDateTimeSchema.safeParse(target).success) {
    return { success: false, error: "Invalid target timestamp" };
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
  if (!ctx.ok) return { success: false, error: ctx.error };
  if (at !== null && !isoDateTimeSchema.safeParse(at).success) {
    return { success: false, error: "Invalid freeze timestamp" };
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
  if (!ctx.ok) return { success: false, error: ctx.error };
  if (!isoDurationSchema.safeParse(duration).success) {
    return { success: false, error: "Invalid duration" };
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
  if (!ctx.ok) return { success: false, error: ctx.error };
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
  if (!ctx.ok) return { success: false, mode: "legacy", error: ctx.error };
  if (!isoDateTimeSchema.safeParse(mockedAt).success) {
    return { success: false, mode: "legacy", error: "Invalid timestamp" };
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
    return { success: false, mode: "legacy", error: describeFetchError(error) };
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
  if (!ctx.ok) return { success: false, error: ctx.error };
  try {
    const stdout = await executeRemoteCommand(
      legacyCredentials(ctx.environment),
      "date -u +%Y-%m-%dT%H:%M:%SZ"
    );
    const now = stdout.trim();
    const remoteMs = new Date(now).getTime();
    if (Number.isNaN(remoteMs)) {
      return {
        success: false,
        error: `Invalid date output from server: ${now}`,
      };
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
    return { success: false, error: describeFetchError(err) };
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
  if (!ctx.ok) return { success: false, mode: "legacy", error: ctx.error };
  const offsetMs = parseIsoDurationMs(duration);
  if (offsetMs === null) {
    return {
      success: false,
      mode: "legacy",
      error: `Invalid duration: ${duration}`,
    };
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
    return { success: false, mode: "legacy", error: describeFetchError(err) };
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
    return { success: false, mode: "legacy", error: describeFetchError(err) };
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
  if (!ctx.ok) return { success: false, mode: "legacy", error: ctx.error };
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
    return { success: false, mode: "legacy", error: describeFetchError(err) };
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
    throw new HTTPException(ctx.error === "Environment not found" ? 404 : 400, {
      message: ctx.error,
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
    if (!result.success) throw mockTimeFailure(result.error);
    return { mode: "legacy", runId: result.runId };
  }

  if (change.action === "reset") {
    const result = await resetClockIn(scope, environmentId, via);
    if (!result.success) throw mockTimeFailure(result.error);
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
  if (!result.success) throw mockTimeFailure(result.error);
  return { mode: "native", clock: result.data };
}

// The services answer a refused input as "Invalid …"; anything else is the
// clock API or the server failing, which is a bad gateway.
function mockTimeFailure(error: string): HTTPException {
  return new HTTPException(error.startsWith("Invalid") ? 400 : 502, {
    message: error,
  });
}
