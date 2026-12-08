import { posix } from "node:path";
import {
  type BackupFolder,
  backupFoldersOn,
  listSweepServers,
  type SweepServer,
  updateServerDisk,
} from "@/lib/disk/monitor-repository";
import {
  type FreeSpaceCheck,
  freeSpaceCommand,
  measuredMounts,
  type OnMeasured,
  type RemoteCommand,
} from "@/lib/disk/preflight";
import { mountStatus, worstStatus } from "@/lib/disk/status";
import type { ServerDisk, ServerDiskMount } from "@/lib/disk/types";
import { loadServerCredentials } from "@/lib/environments";
import { shq } from "@/lib/sh";
import { openSsh, type SshTarget } from "@/lib/ssh";
import { HostKeyMismatchError } from "@/lib/ssh-connect";

// Disk monitoring (every 15 minutes, and "Check now" on a server): one SSH
// session per server measures `/`, /var, Docker's root dir, /deployments and the
// backup folders of the environments whose DB service runs there. Results are
// stored in `servers.disk`, merged per mount with what job preflights measure.

/**
 * Why a server could not be measured. Only these codes are stored: the raw
 * SSH or shell text can name hosts and paths, and `servers.disk` reaches
 * viewers who may not see how Menara signs in (lib/server-view#toSafeServer).
 */
export type DiskCheckError =
  | "authFailed"
  | "hostKeyMismatch"
  | "unreachable"
  | "timeout"
  | "probeFailed";

const READY_TIMEOUT_MS = 5_000;
const STEP_TIMEOUT_MS = 30_000;
// A mount nobody measured for a day (a removed folder, a deleted container)
// is dropped instead of holding the server's status forever.
const STALE_MOUNT_MS = 24 * 60 * 60 * 1000;
// Servers probed at once by the sweep.
const SWEEP_CONCURRENCY = 4;

class ProbeError extends Error {
  constructor(readonly code: DiskCheckError) {
    super(code);
  }
}

const time = (iso: string) => Date.parse(iso) || 0;

function unknown(error: DiskCheckError, checkedAt: string): ServerDisk {
  return { checkedAt, status: "unknown", mounts: [], error };
}

/**
 * Merges measured mounts into the stored document: per mount the newer
 * `checkedAt` wins, mounts unmeasured for a day are dropped and the status is
 * recomputed. A stored failure newer than every measurement stays.
 * `probedAt` is when a successful probe ran: it counts as a measurement even
 * when every probed path was read-only (no mounts), which reads as "ok".
 */
export function mergeDisk(
  stored: ServerDisk | null,
  measured: ServerDiskMount[],
  now: Date,
  probedAt?: string
): ServerDisk {
  const byMount = new Map((stored?.mounts ?? []).map((m) => [m.mount, m]));
  for (const m of measured) {
    const old = byMount.get(m.mount);
    if (!old || time(old.checkedAt) < time(m.checkedAt))
      byMount.set(m.mount, m);
  }
  const cutoff = now.getTime() - STALE_MOUNT_MS;
  const mounts = [...byMount.values()].filter(
    (m) => time(m.checkedAt) >= cutoff
  );
  const newest = Math.max(
    probedAt ? time(probedAt) : 0,
    ...measured.map((m) => time(m.checkedAt))
  );
  if (stored?.error && time(stored.checkedAt) > newest) {
    return { ...stored, mounts };
  }
  const checkedAt = new Date(
    Math.max(newest, stored ? time(stored.checkedAt) : 0)
  ).toISOString();
  return {
    checkedAt,
    status:
      mounts.length > 0
        ? worstStatus(mounts.map(mountStatus))
        : probedAt
          ? "ok"
          : "unknown",
    mounts,
  };
}

/** Stores measured mounts on the server (see mergeDisk). */
export async function mergeServerDisk(
  serverId: string,
  measured: ServerDiskMount[],
  probedAt?: string
): Promise<ServerDisk | null> {
  return updateServerDisk(serverId, (stored) =>
    mergeDisk(stored, measured, new Date(), probedAt)
  );
}

/**
 * The preflight `onMeasured` for a job's SSH target: refreshes the server's
 * stored mounts. Best effort: never throws, so a failed write can't fail the
 * job.
 */
export function recordMeasuredDisk(target: SshTarget): OnMeasured {
  return async (mounts) => {
    if (!target.serverId || mounts.length === 0) return;
    try {
      await mergeServerDisk(target.serverId, mounts);
    } catch (error) {
      console.error("Storing measured disk space failed:", error);
    }
  };
}

// A refused or dropped connection is "unreachable"; anything that is not a
// network, sign-in, host key or timeout failure (a key that can't be loaded,
// a malformed config) is "probeFailed".
function connectFailure(error: unknown): DiskCheckError {
  if (error instanceof HostKeyMismatchError) return "hostKeyMismatch";
  const level = (error as { level?: unknown } | null)?.level;
  if (level === "client-authentication") return "authFailed";
  if (level === "client-timeout") return "timeout";
  if (level === "client-socket") return "unreachable";
  const message = error instanceof Error ? error.message : String(error);
  return /timed out/i.test(message) ? "timeout" : "probeFailed";
}

type Session = Awaited<ReturnType<typeof openSsh>>;

async function run(
  session: Session,
  { command, stdin }: RemoteCommand
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      stdin === undefined
        ? session.execCommand(command)
        : session.execCommand(command, { stdin }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ProbeError("timeout")),
          STEP_TIMEOUT_MS
        );
      }),
    ]);
    if (result.code !== 0) throw new ProbeError("probeFailed");
    return result.stdout;
  } finally {
    clearTimeout(timer);
  }
}

const DOCKER_ROOT = "__menara_docker_root__";
const DEPLOYMENTS = "__menara_deployments__";
const mountsMarker = (i: number) => `__menara_mounts_${i}__`;

/**
 * Docker's root dir, whether /deployments exists, and the mounts
 * (destination TAB source) of each container. Missing docker, a podman host
 * without DockerRootDir or a missing container leave their section empty.
 */
export function discoveryCommand(containers: string[]): string {
  const format =
    '{{range .Mounts}}{{printf "%s\\t%s\\n" .Destination .Source}}{{end}}';
  return [
    `echo ${DOCKER_ROOT}`,
    "docker info -f '{{.DockerRootDir}}' 2>/dev/null || true",
    `echo ${DEPLOYMENTS}`,
    "[ -d /deployments ] && echo /deployments || true",
    ...containers.flatMap((name, i) => [
      `echo ${mountsMarker(i)}`,
      `docker inspect --format ${shq(format)} ${shq(name)} 2>/dev/null || true`,
    ]),
    "true",
  ].join("; ");
}

type Discovery = {
  dockerRoot: string | null;
  deployments: boolean;
  containerMounts: { destination: string; source: string }[][];
};

function parseDiscovery(output: string, containers: number): Discovery {
  const sections = new Map<string, string[]>();
  let current: string | null = null;
  for (const raw of output.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (/^__menara_[a-z_0-9]+__$/.test(line.trim())) {
      current = line.trim();
      sections.set(current, []);
    } else if (current && line.trim()) {
      sections.get(current)?.push(line);
    }
  }
  const absolute = (s: string | undefined) =>
    s && /^\/\S*$/.test(s.trim()) ? s.trim() : null;
  return {
    dockerRoot: absolute(sections.get(DOCKER_ROOT)?.at(-1)),
    deployments: (sections.get(DEPLOYMENTS) ?? []).some(
      (l) => l.trim() === "/deployments"
    ),
    containerMounts: Array.from({ length: containers }, (_, i) =>
      (sections.get(mountsMarker(i)) ?? []).flatMap((line) => {
        const [destination, source] = line.split("\t");
        return destination?.startsWith("/") && source?.startsWith("/")
          ? [{ destination, source }]
          : [];
      })
    ),
  };
}

/** The host path of `path` inside a container, through its deepest mount. */
function hostPath(
  path: string,
  mounts: { destination: string; source: string }[]
): string | null {
  const norm = (p: string) => posix.normalize(p).replace(/(.)\/+$/, "$1");
  const target = norm(path);
  let best: { destination: string; source: string } | null = null;
  for (const m of mounts) {
    const dest = norm(m.destination);
    const inside =
      dest === "/" || target === dest || target.startsWith(`${dest}/`);
    if (inside && (!best || dest.length > norm(best.destination).length)) {
      best = m;
    }
  }
  if (!best) return null;
  const rest = target.slice(norm(best.destination).length).replace(/^\//, "");
  return rest ? posix.join(best.source, rest) : norm(best.source);
}

function backupChecks(
  folders: BackupFolder[],
  dockerNames: string[],
  discovery: Discovery
): FreeSpaceCheck[] {
  return folders.flatMap((folder): FreeSpaceCheck[] => {
    if (!folder.path.startsWith("/")) return [];
    if (folder.serviceType !== "docker") {
      return [{ path: folder.path, neededBytes: 0 }];
    }
    const mounts =
      discovery.containerMounts[dockerNames.indexOf(folder.serviceName)] ?? [];
    const host = hostPath(folder.path, mounts);
    return host
      ? [{ path: host, neededBytes: 0 }]
      : [
          {
            path: folder.path,
            neededBytes: 0,
            inside: { serviceType: "docker", serviceName: folder.serviceName },
          },
        ];
  });
}

function dedupe(checks: FreeSpaceCheck[]): FreeSpaceCheck[] {
  const seen = new Set<string>();
  return checks.filter((c) => {
    const key = `${c.inside?.serviceName ?? ""}\0${c.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Measures a server's disks with one SSH session. Never throws: a server that
 * can't be reached or measured comes back `unknown` with a DiskCheckError.
 */
export async function probeServerDisk(serverId: string): Promise<ServerDisk> {
  // A credentials or lookup failure (decryption, the DB) is a failed probe,
  // never a throw that would leave the old status in place.
  let target: SshTarget | null;
  let folders: BackupFolder[];
  try {
    target = await loadServerCredentials(serverId);
    folders = target ? await backupFoldersOn(serverId) : [];
  } catch (error) {
    console.error(`Disk check of server ${serverId} could not start:`, error);
    return unknown("probeFailed", new Date().toISOString());
  }
  if (!target) return unknown("probeFailed", new Date().toISOString());
  const dockerNames = [
    ...new Set(
      folders
        .filter((f) => f.serviceType === "docker")
        .map((f) => f.serviceName)
    ),
  ];

  let session: Session;
  try {
    session = await openSsh(target, { readyTimeout: READY_TIMEOUT_MS });
  } catch (error) {
    return unknown(connectFailure(error), new Date().toISOString());
  }
  try {
    const discovery = parseDiscovery(
      await run(session, { command: discoveryCommand(dockerNames) }),
      dockerNames.length
    );
    const checks = dedupe([
      { path: "/", neededBytes: 0 },
      // On an image-based host (Fedora atomic: a read-only composefs `/`)
      // /var is the writable disk; elsewhere it shares `/`'s mount.
      { path: "/var", neededBytes: 0 },
      ...(discovery.dockerRoot
        ? [{ path: discovery.dockerRoot, neededBytes: 0 }]
        : []),
      ...(discovery.deployments
        ? [{ path: "/deployments", neededBytes: 0 }]
        : []),
      ...backupChecks(folders, dockerNames, discovery),
    ]);
    const output = await run(session, freeSpaceCommand(checks, target));
    const checkedAt = new Date().toISOString();
    const { mounts, readOnly } = measuredMounts(checks, output, checkedAt);
    // Every path on a read-only filesystem: nothing here can fill up.
    if (mounts.length === 0 && !readOnly.every(Boolean))
      return unknown("probeFailed", checkedAt);
    return {
      checkedAt,
      status: worstStatus(mounts.map(mountStatus)),
      mounts,
    };
  } catch (error) {
    return unknown(
      error instanceof ProbeError ? error.code : "probeFailed",
      new Date().toISOString()
    );
  } finally {
    session.dispose();
  }
}

/**
 * Probes a server and stores the result: measured mounts are merged; a
 * failure marks the server unknown with its code and keeps the last mounts.
 * Null when the server no longer exists.
 */
export async function checkServerDisk(
  serverId: string
): Promise<ServerDisk | null> {
  const startedAt = Date.now();
  const probed = await probeServerDisk(serverId);
  const { error } = probed;
  if (!error) return mergeServerDisk(serverId, probed.mounts, probed.checkedAt);
  // A result stored after this probe started (a concurrent Check now) is
  // newer than this failure and stays.
  return updateServerDisk(serverId, (stored) =>
    stored && time(stored.checkedAt) >= startedAt
      ? stored
      : {
          checkedAt: probed.checkedAt,
          status: "unknown",
          mounts: stored?.mounts ?? [],
          error,
        }
  );
}

// Failures that another login cannot fix: retrying them every 15 minutes
// only piles up failed sign-ins (pam_faillock, fail2ban can lock the account).
const LOCKOUT_ERRORS = new Set<string>(["authFailed", "hostKeyMismatch"]);

/**
 * Whether the sweep leaves a server alone: its last check failed to sign in
 * or met another host key, and neither its credentials (any edit bumps
 * updatedAt) nor its pinned host key changed since. Check now always probes.
 */
export function sweepSkips(server: SweepServer): boolean {
  const { disk } = server;
  if (!disk?.error || !LOCKOUT_ERRORS.has(disk.error)) return false;
  return server.credentialsChangedAt.getTime() <= time(disk.checkedAt);
}

/**
 * The 15-minute sweep: every server but those sweepSkips leaves alone; one
 * failure never stops the others.
 */
export async function checkAllServersDisk(): Promise<void> {
  const queue = (await listSweepServers())
    .filter((server) => !sweepSkips(server))
    .map((server) => server.id);
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      try {
        await checkServerDisk(id);
      } catch (error) {
        console.error(`Disk check of server ${id} failed:`, error);
      }
    }
  };
  await Promise.all(Array.from({ length: SWEEP_CONCURRENCY }, worker));
}
