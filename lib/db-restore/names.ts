import { createHash } from "node:crypto";
import type { DatabaseType } from "@/lib/services";

/**
 * Names of the databases and files a safe restore works with, next to the
 * live database D: the scratch it loads into (`D__restoring_<stamp>`), the
 * previous copy the swap keeps (`D__previous`), the temporary name an undo
 * swaps through (`D__swapping`) and the safety dump of the engines that
 * cannot rename (`D_previous_<stamp>.<ext>`).
 *
 * When a name does not fit the engine's limit, D is cut (never inside a
 * character) and `_<8 hex of sha256(D)>` is appended before the suffix, so
 * the result stays unique and deterministic per D.
 */

export type RestoreEngine = DatabaseType;

const PREVIOUS = "__previous";
const RESTORING = "__restoring_";
const SWAPPING = "__swapping";
const SAFETY = "_previous_";
const ENGINES: readonly RestoreEngine[] = ["postgres", "mssql", "mysql"];

/** The length of a name as the engine counts it, against its limit. */
const LIMITS: Record<
  RestoreEngine,
  { max: number; size: (s: string) => number }
> = {
  // NAMEDATALEN - 1, in bytes.
  postgres: { max: 63, size: (s) => Buffer.byteLength(s) },
  // sysname is nvarchar(128): UTF-16 code units.
  mssql: { max: 128, size: (s) => s.length },
  // 64 characters.
  mysql: { max: 64, size: (s) => [...s].length },
};

/** Most filesystems' file name limit, in bytes. */
const FILENAME = { max: 255, size: (s: string) => Buffer.byteLength(s) };

/** `yyyymmddHHMMss` in UTC. */
function stamp(at: Date): string {
  return at.toISOString().replace(/\D/g, "").slice(0, 14);
}

function shortHash(d: string): string {
  return createHash("sha256").update(d).digest("hex").slice(0, 8);
}

/** `d + suffix` when it fits, else D cut to fit plus `_<hash>` + suffix. */
function fitName(
  limit: { max: number; size: (s: string) => number },
  d: string,
  suffix: string
): string {
  const plain = `${d}${suffix}`;
  if (limit.size(plain) <= limit.max) return plain;
  const tail = `_${shortHash(d)}${suffix}`;
  const room = limit.max - limit.size(tail);
  let head = "";
  for (const char of d) {
    if (limit.size(head + char) > room) break;
    head += char;
  }
  return `${head}${tail}`;
}

export function previousName(engine: RestoreEngine, d: string): string {
  return fitName(LIMITS[engine], d, PREVIOUS);
}

export function scratchName(
  engine: RestoreEngine,
  d: string,
  at: Date
): string {
  return fitName(LIMITS[engine], d, `${RESTORING}${stamp(at)}`);
}

export function exchangeTempName(engine: RestoreEngine, d: string): string {
  return fitName(LIMITS[engine], d, SWAPPING);
}

/** `ext` is the backup extension, with or without its leading dot. */
export function safetyDumpFilename(d: string, at: Date, ext: string): string {
  return fitName(
    FILENAME,
    d,
    `${SAFETY}${stamp(at)}.${ext.replace(/^\./, "")}`
  );
}

/**
 * Whether `name` is one of the names a restore of D would create (for any
 * engine), so a real database by that name blocks the restore instead of
 * being overwritten.
 */
export function isReservedFor(d: string, name: string): boolean {
  return ENGINES.some((engine) => {
    if (name === previousName(engine, d)) return true;
    if (name === exchangeTempName(engine, d)) return true;
    // The stamp has a fixed width, so the part before it depends on D only.
    const head = scratchName(engine, d, new Date(0)).slice(0, -14);
    return name.startsWith(head) && /^\d{14}$/.test(name.slice(head.length));
  });
}

const ARTIFACT =
  /(__previous|__restoring_\d{14}|__swapping|_previous_\d{14}(\.(sql|sql\.gz|bak))?)$/;

/** Any restore artifact: a previous copy, scratch, exchange name or safety dump. */
export function isRestoreArtifact(name: string): boolean {
  return ARTIFACT.test(name);
}
