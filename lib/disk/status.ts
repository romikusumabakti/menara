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
