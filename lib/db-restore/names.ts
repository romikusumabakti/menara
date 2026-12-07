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
const RETIRING = "__retiring";
const SAFETY = "_previous_";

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

/**
 * `d + suffix` when it fits (and every character of D may stand in it), else
 * D cut to fit — before the first character it may not hold — plus `_<hash>`
 * + suffix.
 */
function fitName(
  limit: { max: number; size: (s: string) => number },
  d: string,
  suffix: string,
  allowed: (head: string, char: string) => boolean = () => true
): string {
  const plain = `${d}${suffix}`;
  const clean = [...d].every((char, i, all) =>
    allowed(all.slice(0, i).join(""), char)
  );
  if (clean && limit.size(plain) <= limit.max) return plain;
  const tail = `_${shortHash(d)}${suffix}`;
  const room = limit.max - limit.size(tail);
  let head = "";
  for (const char of d) {
    if (!allowed(head, char) || limit.size(head + char) > room) break;
    head += char;
  }
  return `${head}${tail}`;
}

/**
 * What a backup filename may hold (lib/validation backupFilenameSchema):
 * letters, digits, `_`, `.` and `-`, never `..`.
 */
function backupFilenameChar(head: string, char: string): boolean {
  if (!/^[\w.-]$/.test(char)) return false;
  return !(char === "." && head.endsWith("."));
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

/**
 * The name an older previous copy moves to while a swap makes room for the
 * new one; it is dropped once the swap has succeeded.
 */
export function retiringName(engine: RestoreEngine, d: string): string {
  return fitName(LIMITS[engine], d, RETIRING);
}

/**
 * `ext` is the backup extension, with or without its leading dot. A D the
 * backup filename check would reject (a `$`, a space, a non-ASCII letter)
 * gets the shortened+hash form, so the file can be restored like a backup.
 */
export function safetyDumpFilename(d: string, at: Date, ext: string): string {
  return fitName(
    FILENAME,
    d,
    `${SAFETY}${stamp(at)}.${ext.replace(/^\./, "")}`,
    backupFilenameChar
  );
}

/**
 * Whether `name` is one of the names a restore of D on `engine` would
 * create, so a real database by that name blocks the restore instead of
 * being overwritten. SQL Server and MySQL compare names case-insensitively
 * (the default collation / lower_case_table_names on the hosts we manage),
 * so they are compared that way here too; PostgreSQL names are exact.
 */
export function isReservedFor(
  engine: RestoreEngine,
  d: string,
  name: string
): boolean {
  const norm =
    engine === "postgres" ? (s: string) => s : (s: string) => s.toLowerCase();
  const n = norm(name);
  if (n === norm(previousName(engine, d))) return true;
  if (n === norm(exchangeTempName(engine, d))) return true;
  if (n === norm(retiringName(engine, d))) return true;
  // The stamp has a fixed width, so the part before it depends on D only.
  const head = norm(scratchName(engine, d, new Date(0)).slice(0, -14));
  return n.startsWith(head) && /^\d{14}$/.test(n.slice(head.length));
}

export type RestoreArtifactKind =
  | "previous"
  | "restoring"
  | "swapping"
  | "retiring"
  | "safetyDump";

const ARTIFACTS: [RestoreArtifactKind, RegExp][] = [
  ["previous", /^(.+)__previous$/s],
  ["restoring", /^(.+)__restoring_\d{14}$/s],
  ["swapping", /^(.+)__swapping$/s],
  ["retiring", /^(.+)__retiring$/s],
  ["safetyDump", /^(.+)_previous_\d{14}\.(sql|sql\.gz|bak)$/s],
];

/**
 * Parse a database or file name shaped like a restore artifact. Only the
 * shape: a real database can carry such a name, so whether it IS an
 * artifact is decided by the caller (bookkeeping, whether `base` exists).
 * `base` is the name without its suffix; for a shortened name that is D's
 * cut head plus `_<hash>`, not D itself.
 */
export function parseRestoreArtifact(
  name: string
): { base: string; kind: RestoreArtifactKind } | null {
  for (const [kind, pattern] of ARTIFACTS) {
    const m = pattern.exec(name);
    if (m?.[1]) return { base: m[1], kind };
  }
  return null;
}

/**
 * Whether `name` has the shape of a database a restore creates (previous,
 * scratch, swapping, retiring), as the engine compares names. A new
 * database (create, rename target) by such a name is refused: it could
 * later be taken for a restore's own copy.
 */
export function isRestoreArtifactName(
  engine: RestoreEngine,
  name: string
): boolean {
  const artifact = parseRestoreArtifact(
    engine === "postgres" ? name : name.toLowerCase()
  );
  return artifact !== null && artifact.kind !== "safetyDump";
}

/**
 * The names among `names` (one server's databases) that are a restore's
 * own databases and so are not offered anywhere people pick a database:
 * the previous copies the bookkeeping records (`recorded`), and scratch or
 * swapping leftovers whose base database is on the server too (they never
 * held data anyone needs). An unrecorded previous or retiring database stays
 * visible (Ruling 22): it may be someone's data, and it is adopted from the
 * previous-copy view. Never by the suffix alone.
 */
export function hiddenRestoreArtifacts(
  engine: RestoreEngine,
  names: string[],
  recorded: string[]
): Set<string> {
  const norm =
    engine === "postgres" ? (s: string) => s : (s: string) => s.toLowerCase();
  const recordedSet = new Set(recorded.map(norm));
  const hidden = new Set<string>();
  for (const name of names) {
    if (!isRestoreArtifactName(engine, name)) continue;
    if (recordedSet.has(norm(name))) {
      hidden.add(name);
      continue;
    }
    const kind = parseRestoreArtifact(norm(name))?.kind;
    if (kind !== "restoring" && kind !== "swapping") continue;
    if (
      names.some(
        (base) => norm(base) !== norm(name) && isReservedFor(engine, base, name)
      )
    ) {
      hidden.add(name);
    }
  }
  return hidden;
}
