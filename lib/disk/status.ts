export const GiB = 1024 ** 3;

export type DiskStatus = "ok" | "warning" | "critical";

const RANK: Record<DiskStatus, number> = { ok: 0, warning: 1, critical: 2 };

/** warning: free < 10% or < 5 GiB; critical: free < 5% or < 2 GiB. */
export function mountStatus(m: {
  totalBytes: number;
  freeBytes: number;
}): DiskStatus {
  const ratio = m.totalBytes > 0 ? m.freeBytes / m.totalBytes : 0;
  if (ratio < 0.05 || m.freeBytes < 2 * GiB) return "critical";
  if (ratio < 0.1 || m.freeBytes < 5 * GiB) return "warning";
  return "ok";
}

export function worstStatus(statuses: DiskStatus[]): DiskStatus {
  return statuses.reduce<DiskStatus>(
    (worst, s) => (RANK[s] > RANK[worst] ? s : worst),
    "ok"
  );
}

type MountLike = { mount: string; totalBytes: number; freeBytes: number };

/** The mount closest to full: worst status first, then the lowest free share. */
export function worstMount<T extends MountLike>(mounts: T[]): T | null {
  let worst: T | null = null;
  let worstRank = -1;
  let worstRatio = Number.POSITIVE_INFINITY;
  for (const m of mounts) {
    const rank = RANK[mountStatus(m)];
    const ratio = m.totalBytes > 0 ? m.freeBytes / m.totalBytes : 0;
    if (rank > worstRank || (rank === worstRank && ratio < worstRatio)) {
      worst = m;
      worstRank = rank;
      worstRatio = ratio;
    }
  }
  return worst;
}

/**
 * A measured mount name: `/data` on the host, `<container>:/data` when the
 * path was measured inside a container.
 */
export function splitMountName(name: string): {
  container: string | null;
  mount: string;
} {
  const i = name.indexOf(":");
  if (i <= 0) return { container: null, mount: name };
  return { container: name.slice(0, i), mount: name.slice(i + 1) };
}

/**
 * The mount holding a backup folder: among the measured mounts whose paths
 * include it (the host and the container view can both do), the one with the
 * least free space. Null when the folder was never measured.
 */
export function backupFolderMount<T extends MountLike & { paths: string[] }>(
  disk: { status: string; mounts: T[] } | null | undefined,
  folder: string | null | undefined
): T | null {
  if (!(disk && folder) || disk.status === "unknown") return null;
  const holding = disk.mounts.filter((m) => m.paths.includes(folder));
  return holding.reduce<T | null>(
    (least, m) => (least && least.freeBytes <= m.freeBytes ? least : m),
    null
  );
}
