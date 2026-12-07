import {
  type AccessScope,
  accessScopeFromSession,
  requireProjectPermissionIn,
  scopeGrantRole,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { requireSession } from "@/lib/auth-session";
import { orgGrantRole } from "@/lib/authz";
import type { EnvironmentWithServers } from "@/lib/db/schema";
import { previousName } from "@/lib/db-restore/names";
import { loadEnvironmentWithServers } from "@/lib/environments";
import { enqueue } from "@/lib/queue";
import {
  buildDbShellCommand,
  buildMysqlCommand,
  buildSqlcmdCommand,
  dbAdminUser,
  dbConfig,
} from "@/lib/services";
import { shq } from "@/lib/sh";
import { executeRemoteCommand } from "@/lib/ssh";
import { sshTarget } from "@/lib/ssh-connect";
import { databaseNameSchema, uuidSchema } from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import {
  type DatabaseActor,
  scopeActor,
  sessionActor,
} from "@/server/services/database-actor";
import {
  filterAllowedDatabaseNames,
  requireUnconfined,
} from "@/server/services/database-hosts";
import {
  previousCopiesHere,
  requireNoPreviousCopyFor,
  requireNotPreviousCopy,
  requireUnreservedName,
  sameDatabaseName,
  withoutRestoreArtifacts,
} from "@/server/services/previous-copy-guards";
import { createRunOrRefuse } from "@/server/services/teardown-runs";

export interface DatabaseEntry {
  name: string;
  isDefault: boolean;
  // On-disk size in bytes. Best-effort: undefined when the probe couldn't
  // measure it (e.g. the injected default db, or a size column that failed to
  // parse). The UI simply omits the badge when absent.
  sizeBytes?: number;
  // Whether a restore kept a previous copy of it (from the bookkeeping, no
  // server call): the page fetches that copy only for these.
  hasPreviousCopy: boolean;
  // Its D__previous is on the server but no record names it (a swap engine
  // only): a restore of it is refused until someone adopts or removes that
  // copy, so the page opens the copy's view for these too (Adopt).
  hasUnrecordedPreviousCopy: boolean;
}

/**
 * A previous copy whose database is no longer on the server (dropped, kept
 * as a rescue): the page offers "Restore previous version as D".
 */
export interface OrphanedCopy {
  database: string;
  mechanism: "swap" | "dump";
}

type DatabaseListResult =
  | { success: true; data: DatabaseEntry[]; orphanedCopies: OrphanedCopy[] }
  | { success: false; error: string };

type ListedDatabase = Omit<
  DatabaseEntry,
  "hasPreviousCopy" | "hasUnrecordedPreviousCopy"
>;

// The actual SSH probe, with no session/request state. Throws on any failure.
async function probeDatabaseList(
  environment: EnvironmentWithServers
): Promise<ListedDatabase[]> {
  const dbSvc = dbConfig(environment);
  return withDefaultDatabase(
    await probeServerDatabases(environment),
    dbSvc.dbName
  );
}

/**
 * Every database the server reports, a restore's own ones included, and
 * nothing added: the configured database is missing when it is.
 */
export async function probeServerDatabases(
  environment: EnvironmentWithServers
): Promise<{ name: string; sizeBytes?: number }[]> {
  const dbSvc = dbConfig(environment);
  const cmd = buildDatabaseListCommand(environment);
  const output = await executeRemoteCommand(sshTarget(dbSvc.server), cmd);
  return parseDatabaseList(output);
}

// Per-engine listing command. Each emits one `name|sizeBytes` line per database
// so probeDatabaseList can share a single parser; a size that can't be computed
// is simply omitted from the line.
function buildDatabaseListCommand(environment: EnvironmentWithServers): string {
  const dbSvc = dbConfig(environment);
  if (dbSvc.dbType === "mssql") {
    if (!dbSvc.dbPassword) {
      throw new Error(
        "Environment dbPassword is required to list MSSQL databases"
      );
    }
    // Skip the four system databases (database_id 1-4: master, tempdb, model,
    // msdb). `-h -1` drops the header, `-W` trims trailing spaces so each line
    // is a clean database name. `SET NOCOUNT ON` suppresses the row-count tail.
    // Emit `name|sizeBytes` (size = SUM of file pages × 8 KB) so listing and
    // size come back in one round-trip; parsing tolerates a missing size.
    const query =
      "SET NOCOUNT ON; SELECT name + '|' + CAST(CAST((SELECT SUM(mf.size) FROM sys.master_files mf WHERE mf.database_id = d.database_id) AS BIGINT) * 8192 AS VARCHAR(32)) FROM sys.databases d WHERE database_id > 4 ORDER BY name;";
    return buildSqlcmdCommand(
      query,
      dbAdminUser(dbSvc.dbType, dbSvc.dbUser),
      dbSvc.dbPassword,
      dbSvc.serviceType,
      dbSvc.serviceName,
      ["-h", "-1", "-W"]
    );
  }
  if (dbSvc.dbType === "mysql") {
    if (!dbSvc.dbPassword) {
      throw new Error(
        "Environment dbPassword is required to list MySQL databases"
      );
    }
    // Sizes come from information_schema, which reports InnoDB's own estimate
    // rather than the bytes on disk — close enough for a UI badge, and the only
    // figure available without shelling into the data directory. Skip the four
    // schemas the engines own (`sys` exists on MySQL only; naming it on MariaDB
    // is harmless). `-N -B` drops the header and forces tab-separated batch
    // output, one row per line.
    const query =
      "SELECT CONCAT(s.SCHEMA_NAME, '|', CAST(COALESCE(SUM(t.DATA_LENGTH + t.INDEX_LENGTH), 0) AS UNSIGNED)) " +
      "FROM information_schema.SCHEMATA s " +
      "LEFT JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = s.SCHEMA_NAME " +
      "WHERE s.SCHEMA_NAME NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys') " +
      "GROUP BY s.SCHEMA_NAME ORDER BY s.SCHEMA_NAME;";
    return buildMysqlCommand(
      query,
      dbAdminUser(dbSvc.dbType, dbSvc.dbUser),
      dbSvc.dbPassword,
      dbSvc.serviceType,
      dbSvc.serviceName,
      ["-N", "-B"]
    );
  }
  // `-tAc`: tuples-only, unaligned, run-command — one `datname|sizeBytes` per
  // line (pg_database_size gives on-disk bytes). Exclude template databases
  // (template0/template1) which can't be backed up or restored into.
  const query =
    "SELECT datname || '|' || pg_database_size(datname) FROM pg_database WHERE datistemplate = false ORDER BY datname";
  const inner = `psql -U postgres -tAc ${shq(query)}`;
  return buildDbShellCommand(dbSvc.serviceType, dbSvc.serviceName, inner, {
    runAsUser: "postgres",
    server: dbSvc.server,
  });
}

function parseDatabaseList(
  output: string
): { name: string; sizeBytes?: number }[] {
  // Each line is `name|sizeBytes`. Split on the first `|` only — validated
  // database names never contain one, and a line with no `|` (older query, or
  // a size that failed to compute) still yields a usable name.
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const sep = line.indexOf("|");
      const name = sep >= 0 ? line.slice(0, sep) : line;
      const sizeStr = sep >= 0 ? line.slice(sep + 1).trim() : "";
      const size = Number(sizeStr);
      return {
        name,
        sizeBytes:
          sizeStr !== "" && Number.isFinite(size) && size >= 0
            ? size
            : undefined,
      };
    });
}

function withDefaultDatabase(
  entries: { name: string; sizeBytes?: number }[],
  defaultDbName: string
): ListedDatabase[] {
  // Always surface the configured database, even if the enumeration somehow
  // missed it (permissions, race), and mark it as the default.
  if (!entries.some((e) => e.name === defaultDbName)) {
    entries.unshift({ name: defaultDbName, sizeBytes: undefined });
  }
  return entries.map((e) => ({
    ...e,
    isDefault: e.name === defaultDbName,
  }));
}

// Enumerate the databases that live on the environment's DB server, so the picker
// can offer targets other than the environment's configured "default" database.
// Synchronous SSH (like getBackupList); the timeout guard in
// executeRemoteCommand bounds it. Not cached server-side: the client's query
// cache keeps repeat navigations off the remote host.
export async function getDatabaseList(
  environmentId: string
): Promise<DatabaseListResult> {
  return listDatabases(sessionActor, environmentId);
}

/** getDatabaseList for a scope (an agent's); never a strong sign-in. */
export async function getDatabaseListFor(
  scope: AccessScope,
  environmentId: string
): Promise<DatabaseListResult> {
  return listDatabases(scopeActor(scope), environmentId);
}

async function listDatabases(
  actor: DatabaseActor,
  environmentId: string
): Promise<DatabaseListResult> {
  const { grantRole } = await actor.require(
    { environmentId },
    { project: ["read"] }
  );
  if (!uuidSchema.safeParse(environmentId).success) {
    return { success: false, error: "Invalid environment id" };
  }
  try {
    const environment = await loadEnvironmentWithServers(environmentId);
    if (!environment) throw new Error("Environment not found");
    // A shared host lists every environment's databases; show only the ones
    // the caller may act on. A restore's previous copies and leftovers are
    // shown with their database, not as databases of their own.
    const listed = await probeDatabaseList(environment);
    // Previous copies come from the bookkeeping, with no server call.
    const copies = await previousCopiesHere(environment);
    const norm = sameDatabaseName(environment);
    const withCopy = new Set(copies.map((c) => norm(c.database)));
    const present = new Set(listed.map((e) => norm(e.name)));
    // From the listing already read: a D__previous no swap record names.
    const engine = swapEngineOf(environment);
    const recordedNames = new Set(
      copies.filter((c) => c.mechanism === "swap").map((c) => norm(c.copyName))
    );
    const unrecordedCopy = (name: string) => {
      if (!engine) return false;
      const previous = norm(previousName(engine, name));
      return present.has(previous) && !recordedNames.has(previous);
    };
    const data = filterAllowedDatabaseNames(
      environment,
      grantRole,
      await withoutRestoreArtifacts(environment, listed)
    ).map((e) => ({
      ...e,
      hasPreviousCopy: withCopy.has(norm(e.name)),
      hasUnrecordedPreviousCopy: unrecordedCopy(e.name),
    }));
    const orphanedCopies = filterAllowedDatabaseNames(
      environment,
      grantRole,
      copies
        .filter((c) => !present.has(norm(c.database)))
        .map((c) => ({ name: c.database, mechanism: c.mechanism }))
    ).map((c) => ({ database: c.name, mechanism: c.mechanism }));
    return { success: true, data, orphanedCopies };
  } catch (error) {
    // Don't surface raw SSH stderr (paths, hostnames) to the client. "Environment
    // not found" / the mssql-password message are safe and stay verbatim.
    const message = (error as Error).message;
    if (
      message === "Environment not found" ||
      message.startsWith("Environment ")
    ) {
      return { success: false, error: message };
    }
    console.error(
      `Failed to list databases for environment ${environmentId}:`,
      error
    );
    return { success: false, error: "Failed to list databases" };
  }
}

// The engines that keep a previous copy as a database (dedicated
// PostgreSQL, SQL Server); null for the safety-dump ones.
function swapEngineOf(
  environment: EnvironmentWithServers
): "postgres" | "mssql" | null {
  const dbSvc = dbConfig(environment);
  if (dbSvc.dbType === "mssql") return "mssql";
  if (dbSvc.dbType === "postgres" && dbSvc.dbKind !== "shared") {
    return "postgres";
  }
  return null;
}

export async function createDatabase(
  environmentId: string,
  options: { database: string }
): Promise<{ runId: string }> {
  const session = await requireSession();
  return requestDatabaseCreate(
    await accessScopeFromSession(),
    orgGrantRole(session),
    environmentId,
    options
  );
}

/** createDatabase for a scope (an MCP token's); never a strong sign-in. */
export async function createDatabaseFor(
  scope: AccessScope,
  environmentId: string,
  options: { database: string },
  via?: WriteVia
): Promise<{ runId: string }> {
  return requestDatabaseCreate(
    scope,
    scopeGrantRole(scope),
    environmentId,
    options,
    via
  );
}

// grantRole is the org role the shared-database confinement reads: the
// session's for a strong sign-in, none for a scope (lib/access-scope).
async function requestDatabaseCreate(
  scope: AccessScope,
  grantRole: string | null | undefined,
  environmentId: string,
  options: { database: string },
  via?: WriteVia
): Promise<{ runId: string }> {
  if (!uuidSchema.safeParse(environmentId).success) {
    throw new Error("Invalid environment id");
  }
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { database: ["create"] }
  );
  const parsed = databaseNameSchema.safeParse(options.database);
  if (!parsed.success) {
    throw new Error("Invalid database name");
  }
  const database = parsed.data;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error("Environment not found");
  await requireUnconfined(environment, grantRole);
  await requireUnreservedName(environment, database);

  const runId = await createRunOrRefuse({
    environmentId: environment.id,
    userId: scope.userId,
    description: `Create database (${database})`,
  });
  await enqueue("db/database.create.requested", {
    environmentId: environment.id,
    database,
    runId,
  });
  await recordActivity({
    actorId: scope.userId,
    action: "database.created",
    entityType: "environment",
    entityId: environment.id,
    data: {
      environment: environment.name,
      database,
      runId,
      ...viaActivityData(via),
    },
  });
  return { runId };
}

export async function dropDatabase(
  environmentId: string,
  options: { database: string }
): Promise<{ runId: string }> {
  return requestDatabaseDrop(sessionActor, environmentId, options);
}

/** dropDatabase for a scope (an agent's); never a strong sign-in. */
export async function dropDatabaseFor(
  scope: AccessScope,
  environmentId: string,
  options: { database: string },
  via?: WriteVia
): Promise<{ runId: string }> {
  return requestDatabaseDrop(scopeActor(scope, via), environmentId, options);
}

/** The environment's configured database may not be dropped or renamed. */
async function refuseConfigured(database: string): Promise<never> {
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(
    409,
    "databaseIsConfigured",
    t("databaseIsConfigured", { database }),
    { database }
  );
}

async function requestDatabaseDrop(
  actor: DatabaseActor,
  environmentId: string,
  options: { database: string }
): Promise<{ runId: string }> {
  if (!uuidSchema.safeParse(environmentId).success) {
    throw new Error("Invalid environment id");
  }
  const { userId, grantRole } = await actor.require(
    { environmentId },
    { database: ["drop"] }
  );
  const parsed = databaseNameSchema.safeParse(options.database);
  if (!parsed.success) {
    throw new Error("Invalid database name");
  }
  const database = parsed.data;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error("Environment not found");
  await requireUnconfined(environment, grantRole);

  // Guard the environment's configured database — dropping it would break Menara
  // and every other operation that targets it. The worker re-checks too.
  if (database === dbConfig(environment).dbName) {
    await refuseConfigured(database);
  }
  // Dropping a database keeps its previous copy (a rescue); the copy itself
  // is deleted as the previous version of its database.
  await requireNotPreviousCopy(environment, [database]);

  const runId = await createRunOrRefuse({
    environmentId: environment.id,
    userId,
    description: `Drop database (${database})`,
  });
  await enqueue("db/database.drop.requested", {
    environmentId: environment.id,
    database,
    runId,
  });
  await recordActivity({
    actorId: userId,
    action: "database.dropped",
    entityType: "environment",
    entityId: environment.id,
    data: {
      environment: environment.name,
      database,
      runId,
      ...viaActivityData(actor.via),
    },
  });
  return { runId };
}

export async function renameDatabase(
  environmentId: string,
  options: { from: string; to: string }
): Promise<{ runId: string }> {
  return requestDatabaseRename(sessionActor, environmentId, options);
}

/** renameDatabase for a scope (an agent's); never a strong sign-in. */
export async function renameDatabaseFor(
  scope: AccessScope,
  environmentId: string,
  options: { from: string; to: string },
  via?: WriteVia
): Promise<{ runId: string }> {
  return requestDatabaseRename(scopeActor(scope, via), environmentId, options);
}

async function requestDatabaseRename(
  actor: DatabaseActor,
  environmentId: string,
  options: { from: string; to: string }
): Promise<{ runId: string }> {
  if (!uuidSchema.safeParse(environmentId).success) {
    throw new Error("Invalid environment id");
  }
  const { userId, grantRole } = await actor.require(
    { environmentId },
    { database: ["rename"] }
  );
  const parsedFrom = databaseNameSchema.safeParse(options.from);
  if (!parsedFrom.success) {
    throw new Error("Invalid database name");
  }
  const parsedTo = databaseNameSchema.safeParse(options.to);
  if (!parsedTo.success) {
    throw new Error("Invalid new database name");
  }
  const from = parsedFrom.data;
  const to = parsedTo.data;
  if (from === to) {
    const t = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(
      400,
      "databaseRenameSameName",
      t("databaseRenameSameName", { database: from }),
      { database: from }
    );
  }
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error("Environment not found");
  await requireUnconfined(environment, grantRole);

  // Guard the environment's configured database — renaming it would orphan the
  // Menara's configured dbName. The worker re-checks too.
  if (from === dbConfig(environment).dbName) {
    await refuseConfigured(from);
  }
  // The previous copy of `from` follows the rename (the worker); `to` may
  // not look like a restore's database or already have a copy of its own.
  await requireNotPreviousCopy(environment, [from]);
  await requireUnreservedName(environment, to);
  await requireNoPreviousCopyFor(environment, to);

  const runId = await createRunOrRefuse({
    environmentId: environment.id,
    userId,
    description: `Rename database (${from} → ${to})`,
  });
  await enqueue("db/database.rename.requested", {
    environmentId: environment.id,
    from,
    to,
    runId,
  });
  await recordActivity({
    actorId: userId,
    action: "database.renamed",
    entityType: "environment",
    entityId: environment.id,
    data: {
      environment: environment.name,
      from,
      to,
      runId,
      ...viaActivityData(actor.via),
    },
  });
  return { runId };
}
