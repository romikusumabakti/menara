import type { EnvironmentWithServers } from "@/lib/db/schema";
import {
  type DbLocation,
  databasesWithPreviousCopy,
  dbLocationOf,
  getPreviousCopy,
  recordedSwapCopies,
} from "@/lib/db-restore/copies";
import {
  hiddenRestoreArtifacts,
  isRestoreArtifactName,
} from "@/lib/db-restore/names";
import { CodedRunFailure } from "@/lib/jobs/coded-run-failure";
import { dbConfig } from "@/lib/services";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";

// The ordinary database flows (list, create, rename, drop, backup and
// restore targets) and a restore's own databases: previous copies and
// leftovers are kept out of them (spec Goal 5, Ruling 4), and a new name
// may not look like one.

const norm = (engine: string) =>
  engine === "postgres" ? (s: string) => s : (s: string) => s.toLowerCase();

/**
 * The location of the environment's database, or null for a shared binding
 * without a host (restoreLocationUnknown): such a binding has no previous
 * copies, so there is nothing to keep out.
 */
function locationOf(environment: EnvironmentWithServers): DbLocation | null {
  try {
    return dbLocationOf(dbConfig(environment));
  } catch (error) {
    if (
      error instanceof CodedRunFailure &&
      error.code === "restoreLocationUnknown"
    ) {
      return null;
    }
    throw error;
  }
}

/** A coded run failure of the restore family as an HTTP refusal. */
export async function asHttpRefusal(
  error: CodedRunFailure,
  status: 404 | 409
): Promise<CodedHTTPException> {
  const t = await getServerTranslator("actionErrors");
  const params = Object.fromEntries(
    Object.entries(error.params).map(([k, v]) => [
      k,
      typeof v === "number" ? v : String(v),
    ])
  );
  return new CodedHTTPException(
    status,
    error.code,
    t(error.code, params),
    params
  );
}

/**
 * 409 restoreNameReserved for a new database name (create, rename target)
 * shaped like a restore's own database.
 */
export async function requireUnreservedName(
  environment: EnvironmentWithServers,
  name: string
): Promise<void> {
  if (!isRestoreArtifactName(dbConfig(environment).dbType, name)) return;
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(
    409,
    "restoreNameReserved",
    t("restoreNameReserved", { name }),
    { name }
  );
}

/**
 * 409 databaseIsPreviousCopy when one of `names` is the previous copy the
 * bookkeeping records for a database here: it is undone or deleted from
 * that database, never dropped, renamed, backed up or restored into.
 */
export async function requireNotPreviousCopy(
  environment: EnvironmentWithServers,
  names: string[]
): Promise<void> {
  const loc = locationOf(environment);
  if (!loc) return;
  const n = norm(dbConfig(environment).dbType);
  const copies = await recordedSwapCopies(loc);
  for (const name of names) {
    const copy = copies.find((c) => n(c.copyName) === n(name));
    if (!copy) continue;
    const t = await getServerTranslator("actionErrors");
    const params = { database: name, of: copy.database };
    throw new CodedHTTPException(
      409,
      "databaseIsPreviousCopy",
      t("databaseIsPreviousCopy", params),
      params
    );
  }
}

/**
 * 409 previousCopyExists when `name` (a rename target) already has a
 * previous copy recorded: the renamed database would take it over.
 */
export async function requireNoPreviousCopyFor(
  environment: EnvironmentWithServers,
  name: string
): Promise<void> {
  const loc = locationOf(environment);
  if (!loc || !(await getPreviousCopy(loc, name))) return;
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(
    409,
    "previousCopyExists",
    t("previousCopyExists", { database: name }),
    { database: name }
  );
}

/**
 * `entries` without a restore's own databases (hiddenRestoreArtifacts). The
 * environment's configured database always stays. When the bookkeeping
 * cannot be read, only the leftovers whose base is listed are left out.
 */
export async function withoutRestoreArtifacts<T extends { name: string }>(
  environment: EnvironmentWithServers,
  entries: T[]
): Promise<T[]> {
  const dbSvc = dbConfig(environment);
  let recorded: string[] = [];
  try {
    const loc = locationOf(environment);
    recorded = loc
      ? (await recordedSwapCopies(loc)).map((c) => c.copyName)
      : [];
  } catch (error) {
    console.error(
      `Failed to read the previous copies of environment ${environment.id}:`,
      error
    );
  }
  const hidden = hiddenRestoreArtifacts(
    dbSvc.dbType,
    entries.map((e) => e.name),
    recorded
  );
  return entries.filter((e) => e.name === dbSvc.dbName || !hidden.has(e.name));
}

/**
 * `entries` each marked with whether the bookkeeping records a previous
 * copy for it (no server call), so a page only asks for the copy of the
 * database it shows. When the bookkeeping cannot be read, none is marked.
 */
export async function withPreviousCopyFlags<T extends { name: string }>(
  environment: EnvironmentWithServers,
  entries: T[]
): Promise<(T & { hasPreviousCopy: boolean })[]> {
  const n = norm(dbConfig(environment).dbType);
  let withCopy = new Set<string>();
  try {
    const loc = locationOf(environment);
    if (loc) withCopy = new Set((await databasesWithPreviousCopy(loc)).map(n));
  } catch (error) {
    console.error(
      `Failed to read the previous copies of environment ${environment.id}:`,
      error
    );
  }
  return entries.map((e) => ({
    ...e,
    hasPreviousCopy: withCopy.has(n(e.name)),
  }));
}
