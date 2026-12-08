import { type DfMount, MOUNTS_MARKER, parseDfRows } from "@/lib/disk/df";
import { DiskFullError } from "@/lib/disk/errors";
import { GiB } from "@/lib/disk/status";
import type { ServerDiskMount } from "@/lib/disk/types";
import { serverLabel } from "@/lib/jobs/fail-run";
import { privilegedViaStdin } from "@/lib/privileged";
import { buildDbShellCommand, type ServiceType } from "@/lib/services";
import { shq } from "@/lib/sh";
import { executeRemoteCommand, type SshTarget } from "@/lib/ssh";

/** Where a path is seen from: inside a DB service (container, or as its OS user). */
export type DbShellContext = {
  serviceType: ServiceType;
  serviceName: string;
  runAsUser?: string;
};

export type FreeSpaceCheck = {
  path: string;
  neededBytes: number;
  /** Measure from inside this DB service; on the SSH host when absent. */
  inside?: DbShellContext;
};

export type PreflightLog = (line: string) => void | Promise<void>;
export type OnMeasured = (mounts: ServerDiskMount[]) => void | Promise<void>;

const MEASURE_TIMEOUT_MS = 30_000;

/**
 * Seconds one path's measurement may take on the server. A stalled network
 * mount hangs `df` (and the walk's `[ -e ]`) instead of failing; the timeout
 * kills it so probes don't pile up, and the empty section reads as "could not
 * measure". `-k 5` follows with SIGKILL when TERM is ignored.
 */
export const REMOTE_MEASURE_TIMEOUT = "timeout -k 5 20";

const marker = (i: number) => `__menara_df_${i}__`;

export const formatGiB = (bytes: number) => `${(bytes / GiB).toFixed(1)} GiB`;

/** A remote command and what to write to its stdin (a sudo password). */
export type RemoteCommand = { command: string; stdin?: string };

/**
 * buildDbShellCommand for the disk probes, but in sudo-password mode the
 * password travels on stdin (`sudo -S -p ''`), never in the command string.
 * The inner commands (df, stat, psql -c) do not read stdin.
 */
export function dbShellCommand(
  serviceType: ServiceType,
  serviceName: string,
  inner: string,
  opts: { runAsUser?: string; server: SshTarget }
): RemoteCommand {
  if (serviceType !== "systemd" || !opts.runAsUser) {
    return { command: buildDbShellCommand(serviceType, serviceName, inner) };
  }
  return privilegedViaStdin(`bash -c ${shq(inner)}`, opts.server, {
    runAsUser: opts.runAsUser,
  });
}

/**
 * `df` for one path. A path that does not exist yet (a backup folder the job
 * is about to create) is measured at its nearest existing ancestor, the mount
 * it will be created on. Never fails: no row means "could not measure".
 * The mounts of the same shell follow, so parseDf can drop read-only ones.
 */
function measureScript(path: string): string {
  const script =
    `p=${shq(path)}; ` +
    `while [ ! -e "$p" ] && [ "$p" != / ]; do p="\${p%/*}"; [ -n "$p" ] || p=/; done; ` +
    `df -PB1 -- "$p"; echo ${shq(MOUNTS_MARKER)}; cat /proc/self/mounts`;
  return `${REMOTE_MEASURE_TIMEOUT} sh -c ${shq(script)} 2>/dev/null || true`;
}

function segment(check: FreeSpaceCheck, target: SshTarget): RemoteCommand {
  const script = measureScript(check.path);
  if (!check.inside) return { command: script };
  const { serviceType, serviceName, runAsUser } = check.inside;
  const wrapped = dbShellCommand(serviceType, serviceName, script, {
    ...(runAsUser ? { runAsUser } : {}),
    server: target,
  });
  // A stopped container or a refused sudo just leaves the section empty.
  return { ...wrapped, command: `${wrapped.command} 2>/dev/null || true` };
}

/**
 * One shell command measuring every check, each section headed by its marker.
 * In sudo-password mode stdin carries one password line per elevated section:
 * `sudo -S` reads a line at a time, and nothing else in the command reads
 * stdin, so a line left unread (sudo's cached timestamp) is harmless.
 */
export function freeSpaceCommand(
  checks: FreeSpaceCheck[],
  target: SshTarget
): RemoteCommand {
  const segments = checks.map((c) => segment(c, target));
  const command = [
    ...segments.map((s, i) => `echo ${marker(i)}; ${s.command}`),
    "true",
  ].join("; ");
  const stdin = segments.map((s) => s.stdin ?? "").join("");
  return stdin ? { command, stdin } : { command };
}

/** Splits freeSpaceCommand output into one section per check. */
export function freeSpaceSections(output: string, count: number): string[] {
  const out = Array.from({ length: count }, () => "");
  let current = -1;
  for (const line of output.split("\n")) {
    const m = /^__menara_df_(\d+)__$/.exec(line.trim());
    if (m) {
      current = Number(m[1]);
      continue;
    }
    if (current >= 0 && current < count) out[current] += `${line}\n`;
  }
  return out;
}

/**
 * The df row of each check (null when it could not be measured or sits on a
 * read-only filesystem) and the mounts they landed on, one entry per mount
 * with every path on it. `readOnly` tells which checks landed on a read-only
 * filesystem. A mount seen from inside a Docker container is named
 * `<container>:<mount>`: its `/` is the container's own filesystem, not the
 * host's.
 */
export function measuredMounts(
  checks: FreeSpaceCheck[],
  output: string,
  checkedAt: string
): {
  rows: (DfMount | null)[];
  readOnly: boolean[];
  mounts: ServerDiskMount[];
} {
  const parsed = freeSpaceSections(output, checks.length).map(parseDfRows);
  const rows = parsed.map((p) => p.mounts[0] ?? null);
  const readOnly = parsed.map(
    (p) => p.mounts.length === 0 && p.readOnly.length > 0
  );
  const mounts: ServerDiskMount[] = [];
  checks.forEach((check, i) => {
    const row = rows[i];
    if (!row) return;
    const name =
      check.inside?.serviceType === "docker"
        ? `${check.inside.serviceName}:${row.mount}`
        : row.mount;
    const existing = mounts.find((m) => m.mount === name);
    if (existing) {
      if (!existing.paths.includes(check.path)) existing.paths.push(check.path);
      return;
    }
    mounts.push({
      mount: name,
      paths: [check.path],
      totalBytes: row.totalBytes,
      freeBytes: row.freeBytes,
      checkedAt,
    });
  });
  return { rows, readOnly, mounts };
}

/**
 * Refuses a job before it fills a disk: measures every check's path with one
 * SSH call and throws a DiskFullError for the first one with less free space
 * than it needs. A check that cannot be measured (Kubernetes service, relative
 * path, df failing, the SSH call failing) is logged and skipped, never a
 * refusal. `onMeasured` receives the mounts that were measured.
 */
export async function ensureFreeSpace(
  target: SshTarget,
  checks: FreeSpaceCheck[],
  log: PreflightLog,
  onMeasured: OnMeasured = () => {}
): Promise<void> {
  const measurable: FreeSpaceCheck[] = [];
  for (const check of checks) {
    if (check.inside?.serviceType === "kubernetes") {
      await log(
        `⚠ Free space not checked for ${check.path}: Kubernetes services are skipped`
      );
    } else if (!check.path.startsWith("/")) {
      await log(
        `⚠ Free space not checked for ${check.path}: not an absolute path`
      );
    } else {
      measurable.push(check);
    }
  }
  if (measurable.length === 0) return;

  await log(`Checking free disk space on ${target.host}`);
  let output: string;
  try {
    const { command, stdin } = freeSpaceCommand(measurable, target);
    output = await executeRemoteCommand(target, command, {
      timeoutMs: MEASURE_TIMEOUT_MS,
      ...(stdin === undefined ? {} : { stdin }),
      ...(target.password ? { secrets: [target.password] } : {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await log(
      `⚠ Could not check free disk space (${message}) — continuing without the check`
    );
    return;
  }

  const { rows: measured, mounts } = measuredMounts(
    measurable,
    output,
    new Date().toISOString()
  );
  if (mounts.length > 0) {
    try {
      await onMeasured(mounts);
    } catch (err) {
      console.error("Recording measured disk space failed:", err);
    }
  }

  for (const [i, check] of measurable.entries()) {
    const row = measured[i];
    if (!row) {
      await log(
        `⚠ Could not measure free space for ${check.path} — skipping that check`
      );
      continue;
    }
    if (row.freeBytes < check.neededBytes) {
      await log(
        `✗ ${check.path}: ${formatGiB(row.freeBytes)} free, needs ${formatGiB(check.neededBytes)}`
      );
      throw new DiskFullError({
        server: await serverLabel(target),
        host: target.host,
        path: check.path,
        freeBytes: row.freeBytes,
        neededBytes: check.neededBytes,
      });
    }
    await log(
      `✓ ${check.path}: ${formatGiB(row.freeBytes)} free (needs ${formatGiB(check.neededBytes)})`
    );
  }
}
