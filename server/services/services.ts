import {
  type AccessScope,
  accessScopeFromSession,
  requireAnyProjectPermissionIn,
  requireProjectPermissionIn,
  scopeGrantRole,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { requireSession } from "@/lib/auth-session";
import { orgGrantRole } from "@/lib/authz";
import type { EnvironmentWithServers } from "@/lib/db/schema";
import { loadEnvironmentWithServers } from "@/lib/environments";
import { updateEnvironmentHealth } from "@/lib/health/repository";
import { withLatest, withServiceChecks } from "@/lib/health/status";
import type { HealthCheck } from "@/lib/health/types";
import { enqueue } from "@/lib/queue";
import {
  buildLogsCommand,
  buildStatusCommand,
  getServiceConfig,
  hasService,
  parseServiceState,
  type ServiceAction,
  type ServiceRole,
  type ServiceState,
} from "@/lib/services";
import { executeRemoteCommand } from "@/lib/ssh";
import { sshTarget } from "@/lib/ssh-connect";
import {
  serviceActionSchema,
  serviceRoleSchema,
  uuidSchema,
} from "@/lib/validation";
import { requireSharedDbServiceAccess } from "@/server/services/database-hosts";
import { createRunOrRefuse } from "@/server/services/teardown-runs";

export type ServiceStatusResult = {
  role: ServiceRole;
  state: ServiceState;
  raw: string;
  error?: string;
};

// Internal: probe one service against an already-loaded (trusted) environment.
async function probeServiceStatus(
  environment: EnvironmentWithServers,
  role: ServiceRole
): Promise<ServiceStatusResult> {
  const cfg = getServiceConfig(environment, role);
  try {
    const output = await executeRemoteCommand(
      sshTarget(cfg.server),
      buildStatusCommand(cfg.serviceType, cfg.serviceName)
    );
    return {
      role,
      state: parseServiceState(cfg.serviceType, output),
      raw: output.trim(),
    };
  } catch (error) {
    console.error(`Service status probe failed (${role}):`, error);
    return {
      role,
      state: "unknown",
      raw: "",
      error: "Status check failed",
    };
  }
}

// Probe every service the environment has in parallel — each runs against its own server's
// SSH credentials, so there's no cross-server interference.
export async function getAllServiceStatuses(
  environmentId: string
): Promise<ServiceStatusResult[]> {
  return getAllServiceStatusesFor(
    await accessScopeFromSession(),
    environmentId
  );
}

// getAllServiceStatuses for an explicit scope: the live probes run only after
// the permission passed.
export async function getAllServiceStatusesFor(
  scope: AccessScope,
  environmentId: string
): Promise<ServiceStatusResult[]> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { project: ["read"] }
  );
  if (!uuidSchema.safeParse(environmentId).success) {
    return [];
  }
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) return [];
  const roles = (["db", "backend", "frontend"] as const).filter((role) =>
    hasService(environment, role)
  );
  const results = await Promise.all(
    roles.map((role) => probeServiceStatus(environment, role))
  );
  await recordLatestChecks(environmentId, results);
  return results;
}

// Shows the fresh probe on the stored health (display only: a page load never
// confirms a status or notifies, that is the sweep's job). Best effort: the
// status response must not depend on it.
async function recordLatestChecks(
  environmentId: string,
  results: ServiceStatusResult[]
): Promise<void> {
  if (results.length === 0) return;
  try {
    const checkedAt = new Date().toISOString();
    const fresh = results.map(
      (r): Extract<HealthCheck, { kind: "service" }> => ({
        kind: "service",
        role: r.role,
        state: r.state,
      })
    );
    await updateEnvironmentHealth(environmentId, (stored) => ({
      health: stored
        ? withLatest(stored, withServiceChecks(stored.latest, fresh, checkedAt))
        : null,
      notify: null,
    }));
  } catch (error) {
    console.error("Failed to record the service probe on health:", error);
  }
}

export type ServiceLogsResult =
  { found: false } | { found: true; output: string };

const LOGS_TIMEOUT_MS = 20_000;

// A non-follow tail of one service's logs for an explicit scope: the Logs
// page's permission (service:logs on the environment) and its shared
// database container rule, then the same command as the stream without
// `--follow`. The output is raw; callers filter it.
export async function getServiceLogsFor(
  scope: AccessScope,
  environmentId: string,
  role: ServiceRole,
  options: { lines: number; sinceSeconds?: number }
): Promise<ServiceLogsResult> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { service: ["logs"] }
  );
  if (!uuidSchema.safeParse(environmentId).success) return { found: false };
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment || !hasService(environment, role)) return { found: false };
  await requireSharedDbServiceAccess(environment, scopeGrantRole(scope), role);
  const cfg = getServiceConfig(environment, role);
  const output = await executeRemoteCommand(
    sshTarget(cfg.server),
    buildLogsCommand(
      cfg.serviceType,
      cfg.serviceName,
      options.lines,
      cfg.server,
      { follow: false, sinceSeconds: options.sinceSeconds }
    ),
    // In sudo-password mode the command embeds the password: kept out of a
    // failure's logged output.
    {
      timeoutMs: LOGS_TIMEOUT_MS,
      secrets: cfg.server.password ? [cfg.server.password] : [],
    }
  );
  return { found: true, output };
}

export async function controlService(
  environmentId: string,
  role: ServiceRole,
  action: ServiceAction
): Promise<{ runId: string }> {
  const session = await requireSession();
  return requestServiceControl(
    await accessScopeFromSession(),
    orgGrantRole(session),
    environmentId,
    role,
    action
  );
}

/** controlService for a scope (an MCP token's); never a strong sign-in. */
export async function controlServiceFor(
  scope: AccessScope,
  environmentId: string,
  role: ServiceRole,
  action: ServiceAction,
  via?: WriteVia
): Promise<{ runId: string }> {
  return requestServiceControl(
    scope,
    scopeGrantRole(scope),
    environmentId,
    role,
    action,
    via
  );
}

// grantRole is the org role the shared-database rule reads: the session's for
// a strong sign-in, none for a scope (lib/access-scope).
async function requestServiceControl(
  scope: AccessScope,
  grantRole: string | null | undefined,
  environmentId: string,
  role: ServiceRole,
  action: ServiceAction,
  via?: WriteVia
): Promise<{ runId: string }> {
  // Restart is open to QA (service:restart); start and stop need service:control,
  // which also covers restart.
  await requireAnyProjectPermissionIn(
    scope,
    { environmentId },
    action === "restart"
      ? [{ service: ["restart"] }, { service: ["control"] }]
      : [{ service: ["control"] }]
  );
  const parsedRole = serviceRoleSchema.safeParse(role);
  const parsedAction = serviceActionSchema.safeParse(action);
  if (
    !uuidSchema.safeParse(environmentId).success ||
    !parsedRole.success ||
    !parsedAction.success
  ) {
    throw new Error("Invalid request");
  }
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error("Environment not found");

  if (!hasService(environment, parsedRole.data)) {
    throw new Error(`Environment has no ${parsedRole.data} service`);
  }
  await requireSharedDbServiceAccess(environment, grantRole, parsedRole.data);
  const cfg = getServiceConfig(environment, parsedRole.data);
  const runId = await createRunOrRefuse({
    environmentId: environment.id,
    userId: scope.userId,
    description: `${actionLabel(parsedAction.data)} ${parsedRole.data} service (${cfg.serviceName})`,
  });
  await enqueue("service/control.requested", {
    environmentId: environment.id,
    role: parsedRole.data,
    action: parsedAction.data,
    runId,
  });
  await recordActivity({
    actorId: scope.userId,
    action: `service.${SERVICE_ACTION_PAST[parsedAction.data]}`,
    entityType: "environment",
    entityId: environment.id,
    data: {
      environment: environment.name,
      role: parsedRole.data,
      serviceName: cfg.serviceName,
      runId,
      ...viaActivityData(via),
    },
  });
  return { runId };
}

const SERVICE_ACTION_PAST = {
  start: "started",
  stop: "stopped",
  restart: "restarted",
} as const satisfies Record<ServiceAction, string>;

function actionLabel(action: ServiceAction): string {
  if (action === "start") return "Start";
  if (action === "stop") return "Stop";
  return "Restart";
}
