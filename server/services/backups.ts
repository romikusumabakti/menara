import { recordActivity } from "@/lib/activity";
import {
  orgGrantRole,
  requireAnyProjectPermission,
  requireProjectPermission,
} from "@/lib/authz";
import { backupListCommand, parseBackupListing } from "@/lib/backup-listing";
import {
  listBackupRecords,
  setBackupNote as storeBackupNote,
} from "@/lib/backups/metadata";
import type { EnvironmentWithServers } from "@/lib/db/schema";
import { loadEnvironmentWithServers } from "@/lib/environments";
import { dbBackupExtensionPattern, dbOsUser } from "@/lib/jobs/commands";
import { enqueue } from "@/lib/queue";
import { buildDbShellCommand, dbConfig } from "@/lib/services";
import { executeRemoteCommand } from "@/lib/ssh";
import { sshTarget } from "@/lib/ssh-connect";
import type { Backup, BackupEntry } from "@/lib/types";
import {
  backupFilenameSchema,
  backupNoteSchema,
  databaseNameSchema,
  uuidSchema,
} from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import {
  filterAllowedBackups,
  requireAllowedBackup,
  requireAllowedDatabaseNames,
  requireUnconfined,
} from "@/server/services/database-hosts";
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
  files: Backup[]
): Promise<BackupEntry[]> {
  let records: Awaited<ReturnType<typeof listBackupRecords>> = [];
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
  const byName = new Map(records.map((r) => [r.fileName, r]));
  return files.map((file) => {
    const record = byName.get(file.name);
    return {
      ...file,
      note: record?.note ?? null,
      createdBy: record?.createdBy ?? null,
      recorded: record !== undefined,
    };
  });
}

export async function getBackupList(
  environmentId: string
): Promise<BackupListResult> {
  // The Restore flow needs the list as much as the Backup tab does.
  const { session } = await requireAnyProjectPermission({ environmentId }, [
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
      orgGrantRole(session),
      await probeBackupList(environment)
    );
    return { success: true, data: await withRecords(environmentId, files) };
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
  if (!uuidSchema.safeParse(environmentId).success) {
    throw new Error("Invalid environment id");
  }
  const { session } = await requireProjectPermission(
    { environmentId },
    { database: ["backup"] }
  );
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error("Environment not found");
  const database = resolveTargetDatabase(
    dbConfig(environment),
    options.database
  );
  await requireAllowedDatabaseNames(environment, orgGrantRole(session), [
    database,
  ]);

  const note = backupNoteSchema.safeParse(options.note ?? "");
  if (!note.success) throw new Error("Note is too long");
  const compress = options.compress ?? true;
  const runId = await createRunOrRefuse({
    environmentId: environment.id,
    userId: session.user.id,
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
    actorId: session.user.id,
    action: "database.backupRequested",
    entityType: "environment",
    entityId: environment.id,
    data: {
      environment: environment.name,
      database,
      compress: compress ? "true" : "false",
      runId,
    },
  });
  return { runId };
}

export async function setBackupNote(
  environmentId: string,
  filename: string,
  note: string
): Promise<void> {
  if (!uuidSchema.safeParse(environmentId).success) {
    throw new Error("Invalid environment id");
  }
  const { session } = await requireProjectPermission(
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
  await requireAllowedBackup(
    environment,
    orgGrantRole(session),
    parsedFilename.data
  );
  // Only a file that is really in the folder may carry a note: a row for an
  // unknown name would be inherited by a later backup of the same name.
  const files = await probeBackupList(environment);
  if (!files.some((f) => f.name === parsedFilename.data)) {
    const t = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(404, "backupNotFound", t("backupNotFound"));
  }
  await storeBackupNote(environmentId, parsedFilename.data, note, {
    id: session.user.id,
  });
}

export async function restoreDatabaseBackup(
  environmentId: string,
  options: {
    filename: string;
    restartBackend?: boolean;
    database?: string;
    sourceEnvironmentId?: string;
  }
): Promise<{ runId: string }> {
  if (!uuidSchema.safeParse(environmentId).success) {
    throw new Error("Invalid environment id");
  }
  const { session } = await requireProjectPermission(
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
  const dbSvc = dbConfig(environment);
  const database = resolveTargetDatabase(dbSvc, options.database);
  await requireAllowedDatabaseNames(environment, orgGrantRole(session), [
    database,
  ]);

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
    await requireUnconfined(environment, orgGrantRole(session));
    // Reading another environment's backup is a read of that project's data.
    await requireProjectPermission(
      { environmentId: options.sourceEnvironmentId },
      { database: ["backup"] }
    );
    const source = await loadEnvironmentWithServers(
      options.sourceEnvironmentId
    );
    if (!source) throw new Error("Source environment not found");
    if (dbConfig(source).dbType !== dbSvc.dbType) {
      throw new Error("Source environment must have the same database type");
    }
    // Nor may a confined caller replay a shared source's dump into another
    // binding: a non-shared target restores as the superuser, so a dump the
    // caller planted in their shared sandbox would run with superuser rights.
    // (A shared target was already refused above, so this covers every
    // source binding that differs from the target's.)
    await requireUnconfined(source, orgGrantRole(session));
    // The file comes from the source's backup directory.
    await requireAllowedBackup(source, orgGrantRole(session), filename);
    sourceEnvironmentId = source.id;
    sourceEnvironment = source;
  } else {
    await requireAllowedBackup(environment, orgGrantRole(session), filename);
  }

  const isDefault = database === dbSvc.dbName;
  const runId = await createRunOrRefuse({
    environmentId: environment.id,
    userId: session.user.id,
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
    runId,
  });
  await recordActivity({
    actorId: session.user.id,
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
    },
  });
  return { runId };
}
