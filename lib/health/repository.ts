import { and, eq, gt, isNotNull } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  environmentServices,
  environments,
  projects,
  runs,
} from "@/lib/db/schema";
import type { EnvironmentHealth, HealthCheck } from "@/lib/health/types";
import {
  type EnvironmentHealthNotice,
  notifyEnvironmentHealth,
} from "@/lib/notifications";
import type { ServiceType } from "@/lib/services";

/** One registered service of an environment, as the sweep probes it. */
export type SweepService = {
  role: string;
  serverId: string;
  serviceType: ServiceType;
  serviceName: string;
};

/**
 * A `started` run newer than this pauses the environment's sweep; an older one
 * is taken as stuck (its worker died), so it never stops monitoring for good.
 */
export const HEALTH_RUN_SKIP_MAX_AGE_MS = 2 * 60 * 60_000;

/** A run in progress that should pause the sweep (see the bound above). */
function recentStartedRun() {
  return and(
    eq(runs.status, "started"),
    gt(runs.runAt, new Date(Date.now() - HEALTH_RUN_SKIP_MAX_AGE_MS))
  );
}

/** An environment as the sweep sees it. */
export type SweepEnvironment = {
  id: string;
  url: string | null;
  services: SweepService[];
  /**
   * A run started within `HEALTH_RUN_SKIP_MAX_AGE_MS` is in progress: deploys
   * and restores stop services on purpose.
   */
  hasStartedRun: boolean;
};

export async function listSweepEnvironments(): Promise<SweepEnvironment[]> {
  const [envRows, serviceRows, runRows] = await Promise.all([
    db
      .select({ id: environments.id, url: environments.url })
      .from(environments)
      .orderBy(environments.id),
    db
      .select({
        environmentId: environmentServices.environmentId,
        role: environmentServices.role,
        serverId: environmentServices.serverId,
        serviceType: environmentServices.serviceType,
        serviceName: environmentServices.serviceName,
      })
      .from(environmentServices)
      .orderBy(environmentServices.role),
    db
      .selectDistinct({ environmentId: runs.environmentId })
      .from(runs)
      .where(recentStartedRun()),
  ]);
  const running = new Set(runRows.map((r) => r.environmentId));
  const servicesOf = new Map<string, SweepService[]>();
  for (const { environmentId, ...service } of serviceRows) {
    const list = servicesOf.get(environmentId) ?? [];
    list.push(service);
    servicesOf.set(environmentId, list);
  }
  return envRows.map((e) => ({
    id: e.id,
    url: e.url,
    services: servicesOf.get(e.id) ?? [],
    hasStartedRun: running.has(e.id),
  }));
}

/**
 * Clears the stored health of an environment that is no longer monitored (no
 * usable URL, no services), so an old result does not linger as its status.
 * True when there was something to clear.
 */
export async function clearEnvironmentHealth(
  environmentId: string
): Promise<boolean> {
  const cleared = await db
    .update(environments)
    .set({ health: null })
    .where(
      and(eq(environments.id, environmentId), isNotNull(environments.health))
    )
    .returning({ id: environments.id });
  return cleared.length > 0;
}

/** The checks behind a status of `down`: a failed URL, a stopped service. */
function failingChecks(health: EnvironmentHealth): HealthCheck[] {
  return health.latest.checks.filter((check) =>
    check.kind === "url"
      ? !check.ok
      : check.state === "stopped" || check.state === "not-found"
  );
}

/**
 * Read-modify-write of `environments.health` under a row lock, so the sweep
 * and a dashboard write never overwrite each other. The owner and project
 * are read in the same transaction, so a notice goes to whoever owns the
 * environment now; it is sent once the transaction has committed, and only
 * when there is an owner (the stored `notifiedStatus` advances either way).
 * `update` returning a null health writes nothing (`clearEnvironmentHealth`
 * is the way to clear it), and so does `skipWhileRunning` when the
 * environment has a recent run in progress. Null when the environment no
 * longer exists.
 */
export async function updateEnvironmentHealth(
  environmentId: string,
  update: (stored: EnvironmentHealth | null) => {
    health: EnvironmentHealth | null;
    notify: "down" | "recovered" | null;
  },
  options: { skipWhileRunning?: boolean } = {}
): Promise<EnvironmentHealth | null> {
  const { health, notice } = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        health: environments.health,
        name: environments.name,
        slug: environments.slug,
        ownerId: environments.ownerId,
        projectId: environments.projectId,
      })
      .from(environments)
      .where(eq(environments.id, environmentId))
      .for("update");
    if (!row) return { health: null, notice: null };
    if (options.skipWhileRunning) {
      // A run that started while the probes were in flight may have stopped
      // services on purpose: its result is not news.
      const [started] = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.environmentId, environmentId), recentStartedRun()))
        .limit(1);
      if (started) return { health: row.health ?? null, notice: null };
    }
    const { health, notify } = update(row.health ?? null);
    if (!health) return { health: row.health ?? null, notice: null };
    await tx
      .update(environments)
      .set({ health })
      .where(eq(environments.id, environmentId));
    if (!(notify && row.ownerId)) return { health, notice: null };
    const [project] = await tx
      .select({ key: projects.key })
      .from(projects)
      .where(eq(projects.id, row.projectId));
    if (!project) return { health, notice: null };
    const notice: EnvironmentHealthNotice = {
      kind: notify,
      environmentId,
      environmentName: row.name,
      projectId: row.projectId,
      projectKey: project.key,
      envSlug: row.slug,
      ownerId: row.ownerId,
      failing: failingChecks(health),
    };
    return { health, notice };
  });
  // Never fails the write that caused it (createNotification logs and
  // swallows its own errors).
  if (notice) await notifyEnvironmentHealth(notice);
  return health;
}
