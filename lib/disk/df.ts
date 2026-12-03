import { shq } from "@/lib/sh";

export type DfMount = {
  filesystem: string;
  totalBytes: number;
  freeBytes: number;
  mount: string;
};

// `df -P` row: Filesystem, 1-blocks, Used, Available, Capacity, Mounted on.
// POSIX output keeps one line per filesystem; the mount is everything after
// the capacity column, so paths containing spaces survive.
const ROW = /^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(?:\d+%|-)\s+(\S.*)$/;

/**
 * Parses `df -PB1 <paths>` output. The header, pseudo-filesystem rows that
 * report "-" for sizes, error lines and repeated mounts are skipped. "Free" is
 * the Available column, not Used.
 */
export function parseDf(output: string): DfMount[] {
  const mounts: DfMount[] = [];
  for (const raw of output.split("\n")) {
    const match = ROW.exec(raw.replace(/\r$/, "").trim());
    if (!match) continue;
    const [, filesystem = "", total = "", , free = "", mount = ""] = match;
    if (mounts.some((m) => m.mount === mount)) continue;
    mounts.push({
      filesystem,
      totalBytes: Number(total),
      freeBytes: Number(free),
      mount,
    });
  }
  return mounts;
}

/**
 * Shell command measuring `paths`; never fails (a missing path just yields no
 * row). A stalled network mount would hang `df`: after 20 s it is killed and
 * yields no rows, the same as a path that could not be measured.
 */
export function dfCommand(paths: string[]): string {
  return `timeout -k 5 20 df -PB1 -- ${paths.map(shq).join(" ")} 2>/dev/null || true`;
}
