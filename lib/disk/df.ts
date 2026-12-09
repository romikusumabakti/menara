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

export const MOUNTS_MARKER = "#menara-mounts";

// Without a mounts section (older output, or `/proc/self/mounts` unreadable),
// read-only image filesystems are recognized by name: they always report
// 100% used and cannot be written.
const READ_ONLY_FILESYSTEMS = new Set([
  "composefs",
  "squashfs",
  "erofs",
  "iso9660",
]);

const unescapeMount = (path: string) =>
  path.replace(/\\(040|011|012|134)/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8))
  );

/** Mount point -> read-only flag from `/proc/self/mounts`; the last entry wins. */
function readOnlyMounts(section: string): Map<string, boolean> {
  const mounts = new Map<string, boolean>();
  for (const line of section.split("\n")) {
    const [, mountPoint, , options] = line.trim().split(/\s+/);
    if (!mountPoint || options === undefined) continue;
    mounts.set(unescapeMount(mountPoint), options.split(",").includes("ro"));
  }
  return mounts;
}

/**
 * Parses `dfCommand` output. The header, pseudo-filesystem rows that report
 * "-" for sizes, error lines and repeated mounts are skipped; read-only
 * filesystems (a composefs root reports 100% used and can never fill) are
 * returned apart in `readOnly`. Without a mounts section, or with an empty
 * one, read-only image filesystems are recognized by name. "Free" is the
 * Available column, not Used.
 */
export function parseDfRows(output: string): {
  mounts: DfMount[];
  readOnly: DfMount[];
} {
  const markerAt = output.indexOf(MOUNTS_MARKER);
  const dfPart = markerAt < 0 ? output : output.slice(0, markerAt);
  const listed =
    markerAt < 0
      ? null
      : readOnlyMounts(output.slice(markerAt + MOUNTS_MARKER.length));
  const readOnlyFlags = listed && listed.size > 0 ? listed : null;
  const mounts: DfMount[] = [];
  const readOnly: DfMount[] = [];
  for (const raw of dfPart.split("\n")) {
    const match = ROW.exec(raw.replace(/\r$/, "").trim());
    if (!match) continue;
    const [, filesystem = "", total = "", , free = "", mount = ""] = match;
    if ([...mounts, ...readOnly].some((m) => m.mount === mount)) continue;
    const isReadOnly = readOnlyFlags
      ? readOnlyFlags.get(mount) === true
      : READ_ONLY_FILESYSTEMS.has(filesystem);
    (isReadOnly ? readOnly : mounts).push({
      filesystem,
      totalBytes: Number(total),
      freeBytes: Number(free),
      mount,
    });
  }
  return { mounts, readOnly };
}

/** The writable mounts of `dfCommand` output (see parseDfRows). */
export function parseDf(output: string): DfMount[] {
  return parseDfRows(output).mounts;
}

/**
 * Shell command measuring `paths`; never fails (a missing path just yields no
 * row). A stalled network mount would hang `df`: after 20 s it is killed and
 * yields no rows, the same as a path that could not be measured. The mounts
 * of the (SSH shell's) namespace follow the df rows so `parseDf` can drop
 * read-only filesystems.
 */
export function dfCommand(paths: string[]): string {
  return `timeout -k 5 20 df -PB1 -- ${paths.map(shq).join(" ")} 2>/dev/null; echo '${MOUNTS_MARKER}'; cat /proc/self/mounts 2>/dev/null || true`;
}
