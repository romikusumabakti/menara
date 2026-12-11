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
import {
  backupListCommand,
  deletableBackupFolder,
  deleteBackupsCommand,
  parseBackupListing,
} from "@/lib/backup-listing";
import {
  backupDatabase,
  backupSource,
  databaseOf,
  deleteBackupRecords,
  listBackupRecords,
  recordedDatabaseNames,
  setBackupNote as storeBackupNote,
} from "@/lib/backups/metadata";
import type {
  EnvironmentService,
  EnvironmentWithServers,
} from "@/lib/db/schema";
import { recordedDumpCopiesOnServer } from "@/lib/db-restore/copies";
import { parseRestoreArtifact } from "@/lib/db-restore/names";
import { loadEnvironmentWithServers } from "@/lib/environments";
import { dbBackupExtensionPattern, dbOsUser } from "@/lib/jobs/commands";
import { enqueue, pendingJobData } from "@/lib/queue";
import { buildDbShellCommand, dbConfig } from "@/lib/services";
import { executeRemoteCommand } from "@/lib/ssh";
import { sshTarget } from "@/lib/ssh-connect";
import type { Backup, BackupEntry } from "@/lib/types";
import {
  BACKUP_DELETE_ACTIVITY_FILES,
  BACKUP_DELETE_MAX,
  backupFilenameSchema,
  backupNoteSchema,
  databaseNameSchema,
  uuidSchema,
} from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import { requireBackendService } from "@/server/services/backend-guard";
import {
  type DatabaseActor,
  scopeActor,
  sessionActor,
} from "@/server/services/database-actor";
import {
  filterAllowedBackups,
  requireAllowedBackup,
  requireAllowedDatabaseNames,
  requireUnconfined,
} from "@/server/services/database-hosts";
import { probeServerDatabases } from "@/server/services/databases";
import {
  requireNoPreviousCopyFor,
  requireNotPreviousCopy,
  requireUnreservedName,
  sameDatabaseName,
} from "@/server/services/previous-copy-guards";
import { createRunOrRefuse } from "@/server/services/teardown-runs";

type BackupListResult =
  | { success: true; data: BackupEntry[] }
  | { success: false; error: string };

// Resolve the operation's target database. An omitted target (or one equal to
// the environment's configured database) means the trusted "default database" and
// bypasses validation. Any other, client-supplied database is validated against
// databaseNameSchema before it reaches a shell/SQL command.
function resolveTargetDatabase(
  environment: { dbName: string },
  provided: string | undefined
): string {
  if (!provided || provided === environment.dbName) return environment.dbName;
  const parsed = databaseNameSchema.safeParse(provided);
  if (!parsed.success) {
    throw new Error("Invalid database name");
  }
  return parsed.data;
}

// The SSH probe with no session/request state. Throws on failure.
async function probeBackupList(
  environment: EnvironmentWithServers
): Promise<Backup[]> {
  const dbSvc = dbConfig(environment);
  // Match exactly what createDatabaseBackup writes — `.sql` / `.sql.gz` for
  // the SQL-script engines (postgres, mysql) and `.bak` for mssql. Anything
  // else in the folder is ignored so users can't pick an unrestoreable file
  // from the dropdown.
  const extensionPattern = dbBackupExtensionPattern(dbSvc.dbType);

  // Run as the DB's OS user for systemd so the listing works even when the
  // backup dir is mode 700 (typical for Postgres data dirs and mssql backup
  // dirs); no-op for docker/kubernetes where the exec wrapper already enters
  // the container.
  const inner = backupListCommand(dbSvc.dbBackupPath);
  const cmd = buildDbShellCommand(dbSvc.serviceType, dbSvc.serviceName, inner, {
    runAsUser: dbOsUser(dbSvc.dbType),
    server: dbSvc.server,
  });
  const output = await executeRemoteCommand(sshTarget(dbSvc.server), cmd);

  return parseBackupListing(output, extensionPattern);
}

// Join the stored rows by file name. A file without a row (made outside Menara
// or before notes existed) shows no note or creator; rows whose file is gone
// are simply not listed. A failed lookup must not hide the files themselves.
async function withRecords(
  environmentId: string,
  files: Backup[],
  configuredDatabase: string
): Promise<BackupEntry[]> {
  let records: Awaited<ReturnType<typeof listBackupRecords>> = [];
  let recordedNames: string[] = [];
  try {
    records = await listBackupRecords(
      environmentId,
      files.map((f) => f.name)
    );
  } catch (error) {
    console.error(
      `Failed to load backup records for environment ${environmentId}:`,
      error
    );
  }
  try {
    recordedNames = await recordedDatabaseNames(environmentId);
  } catch (error) {
    console.error(
      `Failed to load recorded database names for environment ${environmentId}:`,
      error
    );
  }
  const byName = new Map(records.map((r) => [r.fileName, r]));
  const candidates = [...new Set([configuredDatabase, ...recordedNames])];
  return files.map((file) => {
    const record = byName.get(file.name);
    const createdBy = record?.createdBy ?? null;
    const recorded = record !== undefined;
    return {
      ...file,
      note: record?.note ?? null,
      createdBy,
      recorded,
      database: backupDatabase(
        file.name,
        record?.databaseName ?? null,
        candidates
      ),
      source: backupSource({
        recorded,
        createdBy,
        runDescription: record?.runDescription ?? null,
      }),
    };
  });
}

// The safety-dump files among `names` that the bookkeeping records as a
// previous copy in this environment's backup folder on its server — recorded
// by any database location, since two locations can share one folder. Only
// names shaped like a safety dump are looked up; throws when the bookkeeping
// cannot be read.
async function recordedSafetyDumps(
  environment: EnvironmentWithServers,
  names: string[]
): Promise<Set<string>> {
  const candidates = names.filter(
    (name) => parseRestoreArtifact(name)?.kind === "safetyDump"
  );
  if (candidates.length === 0) return new Set();
  const dbSvc = dbConfig(environment);
  // A copy is this file only when it was written to this very folder.
  const folder = deletableBackupFolder(dbSvc.dbBackupPath);
  if (folder === null) return new Set();
  const recorded = new Set(
    (await recordedDumpCopiesOnServer(dbSvc.serverId))
      .filter(
        (c) =>
          c.copyFolder !== null &&
          deletableBackupFolder(c.copyFolder) === folder
      )
      .map((c) => c.copyName)
  );
  return new Set(candidates.filter((name) => recorded.has(name)));
}

// A safety dump is a previous copy, shown with its database, not a backup.
// An unrecorded file of the same shape may be someone's own and stays; when
// the bookkeeping cannot be read every file stays.
async function withoutPreviousCopies(
  environment: EnvironmentWithServers,
  files: Backup[]
): Promise<Backup[]> {
  try {
    const hidden = await recordedSafetyDumps(
      environment,
      files.map((f) => f.name)
    );
    return files.filter((f) => !hidden.has(f.name));
  } catch (error) {
    console.error(
      `Failed to read the previous copies of environment ${environment.id}:`,
      error
    );
    return files;
  }
}

export async function getBackupList(
  environmentId: string
): Promise<BackupListResult> {
  return listBackups(sessionActor, environmentId);
}

/** getBackupList for a scope (an agent's); never a strong sign-in. */
export async function getBackupListFor(
  scope: AccessScope,
  environmentId: string
): Promise<BackupListResult> {
  return listBackups(scopeActor(scope), environmentId);
}

async function listBackups(
  actor: DatabaseActor,
  environmentId: string
): Promise<BackupListResult> {
  // The Restore flow needs the list as much as the Backup tab does.
  const { grantRole } = await actor.requireAny({ environmentId }, [
    { database: ["backup"] },
    { database: ["restore"] },
  ]);
  if (!uuidSchema.safeParse(environmentId).success) {
    return { success: false, error: "Invalid environment id" };
  }
  try {
    const environment = await loadEnvironmentWithServers(environmentId);
    if (!environment) throw new Error("Environment not found");
    // A shared host keeps every environment's backups in one directory; show
    // only the caller's own.
    const files = filterAllowedBackups(
      environment,
      grantRole,
      await withoutPreviousCopies(
        environment,
        await probeBackupList(environment)
      )
    );
    return {
      success: true,
      data: await withRecords(
        environmentId,
        files,
        dbConfig(environment).dbName
      ),
    };
  } catch (error) {
    const message = (error as Error).message;
    if (message === "Environment not found") {
      return { success: false, error: message };
    }
    // Don't surface raw SSH stderr (paths, hostnames) to the client.
    console.error(
      `Failed to fetch backups for environment ${environmentId}:`,
      error
    );
    return { success: false, error: "Failed to fetch backups" };
  }
}

export async function createDatabaseBackup(
  environmentId: string,
  options: { compress?: boolean; database?: string; note?: string } = {}
): Promise<{ runId: string }> {
  const session = await requireSession();
  return requestDatabaseBackup(
    await accessScopeFromSession(),
    orgGrantRole(session),
    environmentId,
    options
  );
}

/** createDatabaseBackup for a scope (an MCP token's); never a strong sign-in. */
export async function createDatabaseBackupFor(
  scope: AccessScope,
  environmentId: string,
  options: { compress?: boolean; database?: string; note?: string } = {},
  via?: WriteVia
): Promise<{ runId: string }> {
  return requestDatabaseBackup(
    scope,
    scopeGrantRole(scope),
    environmentId,
    options,
    via
  );
}

// grantRole is the org role the shared-database confinement reads: the
// session's for a strong sign-in, none for a scope (lib/access-scope).
async function requestDatabaseBackup(
  scope: AccessScope,
  grantRole: string | null | undefined,
  environmentId: string,
  options: { compress?: boolean; database?: string; note?: string },
  via?: WriteVia
): Promise<{ runId: string }> {
  if (!uuidSchema.safeParse(environmentId).success) {
    throw new Error("Invalid environment id");
  }
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { database: ["backup"] }
  );
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error("Environment not found");
  const database = resolveTargetDatabase(
    dbConfig(environment),
    options.database
  );
  await requireAllowedDatabaseNames(environment, grantRole, [database]);
  // A previous copy is not backed up: it is the backup of its database.
  await requireNotPreviousCopy(environment, [database]);

  const note = backupNoteSchema.safeParse(options.note ?? "");
  if (!note.success) throw new Error("Note is too long");
  const compress = options.compress ?? true;
  const runId = await createRunOrRefuse({
    environmentId: environment.id,
    userId: scope.userId,
    description: compress
      ? `Backup database (${database})`
      : `Backup database (${database}, uncompressed)`,
    kind: "backup",
  });
  // Enqueue only the environmentId + database — the worker re-loads credentials
  // server-side so they never live in the job payload.
  await enqueue("db/backup.requested", {
    environmentId: environment.id,
    compress,
    database,
    runId,
    ...(note.data.trim() && { note: note.data }),
  });
  await recordActivity({
    actorId: scope.userId,
    action: "database.backupRequested",
    entityType: "environment",
    entityId: environment.id,
    data: {
      environment: environment.name,
      database,
      compress: compress ? "true" : "false",
      runId,
      ...viaActivityData(via),
    },
  });
  return { runId };
}

export async function setBackupNote(
  environmentId: string,
  filename: string,
  note: string
): Promise<void> {
  const session = await requireSession();
  return writeBackupNote(
    await accessScopeFromSession(),
    orgGrantRole(session),
    environmentId,
    filename,
    note
  );
}

/** setBackupNote for a scope (an MCP token's); never a strong sign-in. */
export async function setBackupNoteFor(
  scope: AccessScope,
  environmentId: string,
  filename: string,
  note: string,
  _via?: WriteVia
): Promise<void> {
  return writeBackupNote(
    scope,
    scopeGrantRole(scope),
    environmentId,
    filename,
    note
  );
}

async function writeBackupNote(
  scope: AccessScope,
  grantRole: string | null | undefined,
  environmentId: string,
  filename: string,
  note: string
): Promise<void> {
  if (!uuidSchema.safeParse(environmentId).success) {
    throw new Error("Invalid environment id");
  }
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { database: ["backup"] }
  );
  const parsedFilename = backupFilenameSchema.safeParse(filename);
  if (!parsedFilename.success) throw new Error("Invalid backup filename");
  if (!backupNoteSchema.safeParse(note).success) {
    throw new Error("Note is too long");
  }
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error("Environment not found");
  // A shared host keeps every environment's backups in one folder; a confined
  // caller may annotate only their own.
  await requireAllowedBackup(environment, grantRole, parsedFilename.data);
  // Only a file that is really in the folder may carry a note: a row for an
  // unknown name would be inherited by a later backup of the same name.
  const files = await probeBackupList(environment);
  if (!files.some((f) => f.name === parsedFilename.data)) {
    const t = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(404, "backupNotFound", t("backupNotFound"));
  }
  await storeBackupNote(environmentId, parsedFilename.data, note, {
    id: scope.userId,
  });
}

type BackupFolder = Pick<
  EnvironmentService,
  "serverId" | "serviceType" | "serviceName" | "dbBackupPath"
>;

// Two db services whose backup folders are one directory on one machine: the
// same server and path, and for docker/kubernetes the same container (paths
// there are inside it). A shared database host keeps every environment's
// backups in one such folder.
function sameBackupFolder(a: BackupFolder, b: BackupFolder): boolean {
  const folder = (path: string | null) => path?.replace(/\/+$/, "") ?? null;
  return (
    a.serverId === b.serverId &&
    folder(a.dbBackupPath) === folder(b.dbBackupPath) &&
    a.serviceType === b.serviceType &&
    (a.serviceType === "systemd" || a.serviceName === b.serviceName)
  );
}

// The names among `names` that a pending job still needs in this
// environment's backup folder:
// - a restore (waiting or running) reads its source environment's folder (its
//   own when it has none) and, when the file comes from another server,
//   stages a copy under the same name in its target's folder;
// - a SQL Server backup (waiting or running) writes BACKUP DATABASE straight
//   to its final `<database>_<timestamp>.bak`, a name only chosen when it
//   starts, so every `.bak` starting with `<database>_` is refused while one
//   for that database targets this folder. Postgres and MySQL dumps write a
//   temporary name and rename it when complete, so they need no guard.
// Either folder may be this one, also through another environment sharing it.
async function backupsInUse(
  environment: EnvironmentWithServers,
  names: string[]
): Promise<string[]> {
  const wanted = new Set(names);
  const restores = (await pendingJobData("db/restore.requested")).filter((r) =>
    wanted.has(r.filename)
  );
  const baks = names.filter((name) => name.endsWith(".bak"));
  const backups =
    baks.length > 0 ? await pendingJobData("db/backup.requested") : [];
  if (restores.length === 0 && backups.length === 0) return [];
  const here = dbConfig(environment);
  const environments = new Map<string, EnvironmentWithServers | null>([
    [environment.id, environment],
  ]);
  const load = async (id: string) => {
    if (!environments.has(id)) {
      environments.set(id, (await loadEnvironmentWithServers(id)) ?? null);
    }
    return environments.get(id) ?? null;
  };
  const usesThisFolder = async (id: string): Promise<boolean> => {
    if (id === environment.id) return true;
    const otherDb = (await load(id))?.services.find((svc) => svc.role === "db");
    return otherDb ? sameBackupFolder(here, otherDb) : false;
  };
  const inUse = new Set<string>();
  for (const restore of restores) {
    for (const id of [restore.environmentId, restore.sourceEnvironmentId]) {
      if (id && (await usesThisFolder(id))) inUse.add(restore.filename);
    }
  }
  for (const backup of backups) {
    if (!(await usesThisFolder(backup.environmentId))) continue;
    const other = await load(backup.environmentId);
    const otherDb = other?.services.find((svc) => svc.role === "db");
    if (otherDb?.dbType !== "mssql") continue;
    const database = backup.database ?? otherDb.dbName;
    if (!database) continue;
    for (const name of baks) {
      if (name.startsWith(`${database}_`)) inUse.add(name);
    }
  }
  return names.filter((name) => inUse.has(name));
}

/**
 * Deletes backup files of an environment on request. Every name must be a
 * backup basename, one the caller may reach on a shared host, present in the
 * folder now, and not needed by a pending restore or SQL Server backup
 * (backupsInUse); otherwise nothing runs.
 * Then one remote command removes the files as the database's OS user (or
 * inside its container), like the listing. Only files that are really gone
 * lose their stored row; the rest come back in `failed`.
 */
export async function deleteBackups(
  environmentId: string,
  fileNames: string[]
): Promise<{ deleted: string[]; failed: string[] }> {
  return removeBackups(sessionActor, environmentId, fileNames);
}

/** deleteBackups for a scope (an agent's); never a strong sign-in. */
export async function deleteBackupsFor(
  scope: AccessScope,
  environmentId: string,
  fileNames: string[],
  via?: WriteVia
): Promise<{ deleted: string[]; failed: string[] }> {
  return removeBackups(scopeActor(scope, via), environmentId, fileNames);
}

async function removeBackups(
  actor: DatabaseActor,
  environmentId: string,
  fileNames: string[]
): Promise<{ deleted: string[]; failed: string[] }> {
  if (!uuidSchema.safeParse(environmentId).success) {
    throw new Error("Invalid environment id");
  }
  const { userId, grantRole } = await actor.require(
    { environmentId },
    { database: ["backup"] }
  );
  const t = await getServerTranslator("actionErrors");
  if (fileNames.length > BACKUP_DELETE_MAX) {
    throw new CodedHTTPException(
      400,
      "tooManyBackups",
      t("tooManyBackups", { max: BACKUP_DELETE_MAX }),
      {
        max: BACKUP_DELETE_MAX,
      }
    );
  }
  if (fileNames.length === 0) {
    throw new CodedHTTPException(
      400,
      "noBackupsSelected",
      t("noBackupsSelected")
    );
  }
  for (const name of fileNames) {
    if (!backupFilenameSchema.safeParse(name).success) {
      throw new CodedHTTPException(
        400,
        "invalidBackupFilename",
        t("invalidBackupFilename", { file: name }),
        { file: name }
      );
    }
  }
  const names = [...new Set(fileNames)];
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error("Environment not found");
  const dbSvc = dbConfig(environment);
  const folder = deletableBackupFolder(dbSvc.dbBackupPath);
  if (!folder) {
    throw new CodedHTTPException(
      400,
      "unsafeBackupFolder",
      t("unsafeBackupFolder")
    );
  }
  // A shared host keeps every environment's backups in one folder; a confined
  // caller may delete only their own.
  for (const name of names) {
    await requireAllowedBackup(environment, grantRole, name);
  }
  // A safety dump the bookkeeping records is a previous copy: it goes
  // through the previous copy's own delete, which also updates the record.
  const [previousCopy] = await recordedSafetyDumps(environment, names);
  if (previousCopy) {
    throw new CodedHTTPException(
      409,
      "previousCopyUseDelete",
      t("previousCopyUseDelete", { file: previousCopy }),
      { file: previousCopy }
    );
  }
  const present = new Set(
    (await probeBackupList(environment)).map((f) => f.name)
  );
  const missing = names.find((name) => !present.has(name));
  if (missing) {
    throw new CodedHTTPException(404, "backupNotFound", t("backupNotFound"), {
      file: missing,
    });
  }
  const inUse = await backupsInUse(environment, names);
  if (inUse.length > 0) {
    const files = inUse.join(", ");
    throw new CodedHTTPException(
      409,
      "backupInUse",
      t("backupInUse", { files, count: inUse.length }),
      { files, count: inUse.length }
    );
  }

  const cmd = buildDbShellCommand(
    dbSvc.serviceType,
    dbSvc.serviceName,
    deleteBackupsCommand(folder, names),
    { runAsUser: dbOsUser(dbSvc.dbType), server: dbSvc.server }
  );
  let output: string;
  try {
    output = await executeRemoteCommand(sshTarget(dbSvc.server), cmd, 60_000);
  } catch (error) {
    // Which files went is unknown: keep every row, the next listing shows
    // what is still there.
    console.error(
      `Failed to delete backups of environment ${environmentId}:`,
      error
    );
    throw new CodedHTTPException(
      502,
      "backupDeleteFailed",
      t("backupDeleteFailed")
    );
  }
  const left = new Set(
    parseBackupListing(output, dbBackupExtensionPattern(dbSvc.dbType)).map(
      (f) => f.name
    )
  );
  const deleted = names.filter((name) => !left.has(name));
  const failed = names.filter((name) => left.has(name));

  if (deleted.length > 0) {
    // The files are gone: record that first, so a failure removing their
    // rows cannot lose the audit trail.
    const databases = new Set(deleted.map(databaseOf));
    const [database] = databases;
    await recordActivity({
      actorId: userId,
      action: "database.backupDeleted",
      entityType: "environment",
      entityId: environment.id,
      data: {
        environment: environment.name,
        ...(databases.size === 1 && database ? { database } : {}),
        files: deleted.slice(0, BACKUP_DELETE_ACTIVITY_FILES).join(", "),
        count: deleted.length,
        ...viaActivityData(actor.via),
      },
    });
    try {
      await deleteBackupRecords(environmentId, deleted);
    } catch (error) {
      // A leftover row is not shown (its file is gone); keep the result.
      console.error(
        `Failed to remove backup records for environment ${environmentId}:`,
        error
      );
    }
  }
  return { deleted, failed };
}

type RestoreOptions = {
  filename: string;
  restartBackend?: boolean;
  database?: string;
  sourceEnvironmentId?: string;
};

export async function restoreDatabaseBackup(
  environmentId: string,
  options: RestoreOptions
): Promise<{ runId: string }> {
  return requestRestore(sessionActor, environmentId, options);
}

/**
 * restoreDatabaseBackup for a scope (an agent's); never a strong sign-in.
 * `newDatabase`: the restore creates `database`, which must not be on the
 * server yet (restoreTargetExists otherwise), so it replaces nothing.
 */
export async function restoreDatabaseBackupFor(
  scope: AccessScope,
  environmentId: string,
  options: RestoreOptions & { newDatabase?: boolean },
  via?: WriteVia
): Promise<{ runId: string }> {
  return requestRestore(scopeActor(scope, via), environmentId, options);
}

/**
 * Refuses a "new" database whose name a restore reserves for its own copies,
 * that still has a previous version (a dropped database's rescue, which the
 * restore would bury), that is the configured one, or that is already on
 * the server. The worker checks again under the location lock
 * (expectAbsent): the database may appear before the run starts.
 */
async function requireNewDatabase(
  environment: EnvironmentWithServers,
  database: string
): Promise<void> {
  await requireUnreservedName(environment, database);
  await requireNoPreviousCopyFor(environment, database);
  const norm = sameDatabaseName(environment);
  const exists =
    norm(database) === norm(dbConfig(environment).dbName) ||
    (await probeServerDatabases(environment)).some(
      (e) => norm(e.name) === norm(database)
    );
  if (!exists) return;
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(
    409,
    "restoreTargetExists",
    t("restoreTargetExists", { database }),
    { database }
  );
}

async function requestRestore(
  actor: DatabaseActor,
  environmentId: string,
  options: RestoreOptions & { newDatabase?: boolean }
): Promise<{ runId: string }> {
  if (!uuidSchema.safeParse(environmentId).success) {
    throw new Error("Invalid environment id");
  }
  const { userId, grantRole } = await actor.require(
    { environmentId },
    { database: ["restore"] }
  );
  const parsedFilename = backupFilenameSchema.safeParse(options.filename);
  if (!parsedFilename.success) {
    throw new Error("Invalid backup filename");
  }
  const filename = parsedFilename.data;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error("Environment not found");
  // The restart needs a backend; an environment may have none.
  if (options.restartBackend) await requireBackendService(environment);
  const dbSvc = dbConfig(environment);
  const database = resolveTargetDatabase(dbSvc, options.database);
  await requireAllowedDatabaseNames(environment, grantRole, [database]);
  // A previous copy is undone from its database, never restored into.
  await requireNotPreviousCopy(environment, [database]);
  if (options.newDatabase) await requireNewDatabase(environment, database);

  // Resolve an optional cross-environment source. A source equal to (or omitting)
  // the target reads the backup from the target's own dir as before. Any other
  // source must share the target's dbType (postgres↔postgres, mssql↔mssql,
  // mysql↔mysql — which also covers MySQL↔MariaDB, whose dumps interchange); the
  // worker reads it directly when the DB location also matches, otherwise it
  // stages the file across hosts.
  let sourceEnvironmentId: string | undefined;
  let sourceEnvironment: { name: string } | undefined;
  if (
    options.sourceEnvironmentId &&
    options.sourceEnvironmentId !== environmentId
  ) {
    if (!uuidSchema.safeParse(options.sourceEnvironmentId).success) {
      throw new Error("Invalid source environment id");
    }
    // A confined caller restores a shared database only from its own
    // backups.
    await requireUnconfined(environment, grantRole);
    // Reading another environment's backup is a read of that project's data.
    await actor.require(
      { environmentId: options.sourceEnvironmentId },
      { database: ["backup"] }
    );
    const source = await loadEnvironmentWithServers(
      options.sourceEnvironmentId
    );
    if (!source) throw new Error("Source environment not found");
    if (dbConfig(source).dbType !== dbSvc.dbType) {
      const t = await getServerTranslator("actionErrors");
      throw new CodedHTTPException(
        409,
        "restoreSourceEngineMismatch",
        t("restoreSourceEngineMismatch", { source: source.name }),
        { source: source.name }
      );
    }
    // Nor may a confined caller replay a shared source's dump into another
    // binding: a non-shared target restores as the superuser, so a dump the
    // caller planted in their shared sandbox would run with superuser rights.
    // (A shared target was already refused above, so this covers every
    // source binding that differs from the target's.)
    await requireUnconfined(source, grantRole);
    // The file comes from the source's backup directory.
    await requireAllowedBackup(source, grantRole, filename);
    sourceEnvironmentId = source.id;
    sourceEnvironment = source;
  } else {
    await requireAllowedBackup(environment, grantRole, filename);
  }

  const isDefault = database === dbSvc.dbName;
  const runId = await createRunOrRefuse({
    environmentId: environment.id,
    userId,
    description: options.restartBackend
      ? `Restore database ${database} from ${filename} (+ restart backend)`
      : `Restore database ${database} from ${filename}`,
    kind: "restore",
  });
  await enqueue("db/restore.requested", {
    environmentId: environment.id,
    filename,
    // Only forward a non-default target so the worker keeps using its trusted
    // environment.dbName when restoring the default database.
    database: isDefault ? undefined : database,
    restartBackend: options.restartBackend ?? false,
    sourceEnvironmentId,
    ...(options.newDatabase && { expectAbsent: true }),
    runId,
  });
  await recordActivity({
    actorId: userId,
    action: "database.restoreRequested",
    entityType: "environment",
    entityId: environment.id,
    data: {
      environment: environment.name,
      database,
      filename,
      restartBackend: options.restartBackend ? "true" : "false",
      ...(sourceEnvironment && { sourceEnvironment: sourceEnvironment.name }),
      runId,
      ...viaActivityData(actor.via),
    },
  });
  return { runId };
}
