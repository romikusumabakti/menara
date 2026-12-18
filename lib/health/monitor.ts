import { loadServerCredentials } from "@/lib/environments";
import { normalizeProbeUrl, probeUrl } from "@/lib/health/probe";
import {
  clearEnvironmentHealth,
  listSweepEnvironments,
  type SweepEnvironment,
  type SweepService,
  updateEnvironmentHealth,
} from "@/lib/health/repository";
import { nextHealth } from "@/lib/health/status";
import type { HealthCheck, HealthResult } from "@/lib/health/types";
import {
  buildStatusCommand,
  parseServiceState,
  type ServiceState,
} from "@/lib/services";
import { openSsh } from "@/lib/ssh";
import { HostKeyMismatchError } from "@/lib/ssh-connect";

// Health monitoring (every 5 minutes): per environment one GET on its URL and
// one status command per registered service, over one SSH session per server.
// Only the sweep confirms a status (two sweeps in a row) and notifies.

const READY_TIMEOUT_MS = 5_000;
const STEP_TIMEOUT_MS = 15_000;
// Environments probed at once by the sweep.
const SWEEP_CONCURRENCY = 8;

export type HealthDeps = {
  probeUrl: (url: URL) => Promise<Extract<HealthCheck, { kind: "url" }>>;
  /** The state of each service, in order. Never throws. */
  probeServices: (services: SweepService[]) => Promise<ServiceState[]>;
  now: () => Date;
};

type SweepDeps = HealthDeps & {
  list: () => Promise<SweepEnvironment[]>;
  update: typeof updateEnvironmentHealth;
  clear: typeof clearEnvironmentHealth;
};

type Session = Awaited<ReturnType<typeof openSsh>>;

// Throws on a timeout or a dropped session: the caller stops using it.
async function statusOf(
  session: Session,
  service: SweepService
): Promise<ServiceState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      session.execCommand(
        buildStatusCommand(service.serviceType, service.serviceName)
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("timed out")),
          STEP_TIMEOUT_MS
        );
      }),
    ]);
    return result.code === 0
      ? parseServiceState(service.serviceType, result.stdout)
      : "unknown";
  } finally {
    clearTimeout(timer);
  }
}

/** The states of the services on one server, over one SSH session. */
async function probeServer(
  serverId: string,
  services: SweepService[]
): Promise<ServiceState[]> {
  const unknown = services.map((): ServiceState => "unknown");
  let session: Session;
  try {
    const target = await loadServerCredentials(serverId);
    if (!target) return unknown;
    session = await openSsh(target, { readyTimeout: READY_TIMEOUT_MS });
  } catch (error) {
    // The error text can name hosts: log the kind only.
    console.error(
      `Health check of server ${serverId} could not connect:`,
      error instanceof HostKeyMismatchError ? "host key mismatch" : "failed"
    );
    return unknown;
  }
  try {
    const states: ServiceState[] = [];
    for (const service of services) {
      try {
        states.push(await statusOf(session, service));
      } catch {
        // A wedged or dropped session: the rest stay unknown, no more
        // commands (each would wait out its own timeout).
        break;
      }
    }
    return services.map((_, i) => states[i] ?? "unknown");
  } finally {
    session.dispose();
  }
}

async function probeServices(
  services: SweepService[]
): Promise<ServiceState[]> {
  const byServer = new Map<string, number[]>();
  services.forEach((service, i) => {
    byServer.set(service.serverId, [
      ...(byServer.get(service.serverId) ?? []),
      i,
    ]);
  });
  const states: ServiceState[] = services.map(() => "unknown");
  await Promise.all(
    [...byServer].map(async ([serverId, indexes]) => {
      const probed = await probeServer(
        serverId,
        indexes.map((i) => services[i] as SweepService)
      );
      indexes.forEach((index, n) => {
        states[index] = probed[n] ?? "unknown";
      });
    })
  );
  return states;
}

const defaults: HealthDeps = {
  probeUrl: (url) => probeUrl(url),
  probeServices,
  now: () => new Date(),
};

/**
 * Probes one environment's URL and services. The result is dated when the
 * probes began: a stop marker set after that may postdate what they saw.
 */
export async function probeEnvironment(
  env: SweepEnvironment,
  deps: Partial<HealthDeps> = {}
): Promise<HealthResult> {
  const d = { ...defaults, ...deps };
  const checkedAt = d.now().toISOString();
  const url = normalizeProbeUrl(env.url);
  const [urlCheck, states] = await Promise.all([
    url ? d.probeUrl(url) : null,
    env.services.length > 0 ? d.probeServices(env.services) : [],
  ]);
  const checks: HealthCheck[] = [
    ...(urlCheck ? [urlCheck] : []),
    ...env.services.map(
      (service, i): HealthCheck => ({
        kind: "service",
        role: service.role,
        state: states[i] ?? "unknown",
      })
    ),
  ];
  return { checkedAt, checks };
}

/**
 * The 5-minute sweep: every environment with something to probe and no run
 * in progress; one failure never stops the others. An environment with
 * nothing to probe has its stored health cleared, so it reads as not
 * monitored instead of keeping an old result.
 */
export async function checkAllEnvironmentsHealth(
  deps: Partial<SweepDeps> = {}
): Promise<void> {
  const d = {
    ...defaults,
    list: listSweepEnvironments,
    update: updateEnvironmentHealth,
    clear: clearEnvironmentHealth,
    ...deps,
  };
  const all = await d.list();
  const monitored = (env: SweepEnvironment) =>
    normalizeProbeUrl(env.url) !== null || env.services.length > 0;
  for (const env of all.filter((e) => !monitored(e))) {
    try {
      await d.clear(env.id);
    } catch (error) {
      console.error(`Health clear of environment ${env.id} failed:`, error);
    }
  }
  const queue = all.filter((env) => monitored(env) && !env.hasStartedRun);
  const worker = async () => {
    for (let env = queue.shift(); env; env = queue.shift()) {
      try {
        const result = await probeEnvironment(env, d);
        await d.update(
          env.id,
          (stored) => nextHealth(stored, result, d.now()),
          { skipWhileRunning: true }
        );
      } catch (error) {
        console.error(`Health check of environment ${env.id} failed:`, error);
      }
    }
  };
  await Promise.all(Array.from({ length: SWEEP_CONCURRENCY }, worker));
}
