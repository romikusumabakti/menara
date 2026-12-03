import type { DbShellContext } from "@/lib/disk/preflight";
import { GiB } from "@/lib/disk/status";
import {
  dbOsUser,
  pgQuoteLiteral,
  sharedDbRole,
  sqlQuoteString,
} from "@/lib/jobs/commands";
import {
  buildDbShellCommand,
  buildMysqlCommand,
  buildSqlcmdCommand,
  type DatabaseType,
  dbAdminUser,
  type ServiceType,
} from "@/lib/services";
import { shq } from "@/lib/sh";
import { executeRemoteCommand, type SshTarget } from "@/lib/ssh";

// Size and location probes for the free-space preflight. Each returns null on
// any failure (no password, query error, unexpected output): the caller then
// falls back to the minimum or skips the check, never refuses the job.

export type DbProbeService = {
  dbType: DatabaseType;
  dbKind?: string | null;
  dbRole?: string | null;
  dbUser?: string | null;
  dbPassword?: string | null;
  serviceType: ServiceType;
  serviceName: string;
};

const PROBE_TIMEOUT_MS = 30_000;

/** Minimum free space per job (plan Global Constraints). */
export const BACKUP_MIN_BYTES = GiB;
export const RESTORE_MIN_BYTES = 2 * GiB;
export const TRANSFER_MARGIN_BYTES = GiB;
export const MOCK_TIME_NEEDED_BYTES = GiB;
export const DEPLOY_NEEDED_BYTES = 2 * GiB;

/** gzip dumps take about 0.3 of the database's size; anything else 1.0. */
const GZIP_DUMP_FACTOR = 0.3;

/** How the job sees the DB service's files: inside it, as its OS user. */
export function dbShellContext(db: DbProbeService): DbShellContext {
  return {
    serviceType: db.serviceType,
    serviceName: db.serviceName,
    runAsUser: dbOsUser(db.dbType),
  };
}

async function probe(
  target: SshTarget,
  command: string,
  secrets: (string | null | undefined)[] = []
): Promise<string | null> {
  const known = secrets.filter((s): s is string => !!s);
  try {
    return await executeRemoteCommand(target, command, {
      timeoutMs: PROBE_TIMEOUT_MS,
      ...(known.length > 0 ? { secrets: known } : {}),
    });
  } catch {
    return null;
  }
}

function lastLine(output: string | null, pattern: RegExp): string | null {
  if (output === null) return null;
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => pattern.test(l));
  return lines.at(-1) ?? null;
}

function lastNumber(output: string | null): number | null {
  const line = lastLine(output, /^\d+$/);
  if (line === null) return null;
  const n = Number(line);
  return Number.isSafeInteger(n) ? n : null;
}

const mysqlString = (value: string) =>
  `'${value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;

/** The command reporting `database`'s size in bytes, or null when it can't be built. */
export function databaseSizeCommand(
  db: DbProbeService,
  database: string,
  target: SshTarget
): string | null {
  if (db.dbType === "mssql") {
    if (!db.dbPassword) return null;
    // Allocated data files only (type 0); the log is not part of a backup.
    const query =
      "SET NOCOUNT ON; SELECT CAST(SUM(CAST(size AS BIGINT)) * 8192 AS VARCHAR(32)) " +
      `FROM sys.master_files WHERE database_id = DB_ID(N'${sqlQuoteString(database)}') AND type = 0;`;
    return buildSqlcmdCommand(
      query,
      dbAdminUser(db.dbType, db.dbUser),
      db.dbPassword,
      db.serviceType,
      db.serviceName,
      ["-h", "-1", "-W"]
    );
  }
  if (db.dbType === "mysql") {
    if (!db.dbPassword) return null;
    const query =
      "SELECT CAST(COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS UNSIGNED) " +
      `FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${mysqlString(database)};`;
    return buildMysqlCommand(
      query,
      dbAdminUser(db.dbType, db.dbUser),
      db.dbPassword,
      db.serviceType,
      db.serviceName,
      ["-N", "-B"]
    );
  }
  if (db.dbKind === "shared") {
    // A shared binding never connects as postgres (lib/jobs/commands).
    let role: string;
    try {
      role = sharedDbRole({ dbRole: db.dbRole ?? null });
    } catch {
      return null;
    }
    const inner = `psql -X -At -U ${shq(role)} -d ${shq(database)} -c ${shq("SELECT pg_database_size(current_database())")}`;
    return buildDbShellCommand(db.serviceType, db.serviceName, inner);
  }
  const inner = `psql -X -At -U postgres -d postgres -c ${shq(`SELECT pg_database_size(${pgQuoteLiteral(database)})`)}`;
  return buildDbShellCommand(db.serviceType, db.serviceName, inner, {
    runAsUser: "postgres",
    server: target,
  });
}

/**
 * Expected dump size of `database`: its engine-reported size × 0.3 for a gzip
 * dump (Postgres/MySQL compressed), × 1.0 otherwise. Null when unknown.
 */
export async function estimateDumpBytes(
  target: SshTarget,
  db: DbProbeService,
  database: string,
  compress: boolean
): Promise<number | null> {
  if (db.serviceType === "kubernetes") return null;
  const command = databaseSizeCommand(db, database, target);
  if (!command) return null;
  const size = lastNumber(await probe(target, command, [db.dbPassword]));
  if (size === null) return null;
  const gzip = compress && db.dbType !== "mssql";
  return Math.ceil(size * (gzip ? GZIP_DUMP_FACTOR : 1));
}

/** The command printing the engine's data directory, or null when it can't be built. */
export function dataDirectoryCommand(
  db: DbProbeService,
  target: SshTarget
): string | null {
  if (db.dbType === "mssql") {
    if (!db.dbPassword) return null;
    return buildSqlcmdCommand(
      "SET NOCOUNT ON; SELECT CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS NVARCHAR(4000));",
      dbAdminUser(db.dbType, db.dbUser),
      db.dbPassword,
      db.serviceType,
      db.serviceName,
      ["-h", "-1", "-W"]
    );
  }
  if (db.dbType === "mysql") {
    if (!db.dbPassword) return null;
    return buildMysqlCommand(
      "SELECT @@datadir;",
      dbAdminUser(db.dbType, db.dbUser),
      db.dbPassword,
      db.serviceType,
      db.serviceName,
      ["-N", "-B"]
    );
  }
  // A shared binding's role may not read server settings; skip it.
  if (db.dbKind === "shared") return null;
  const inner = `psql -X -At -U postgres -d postgres -c ${shq("SHOW data_directory")}`;
  return buildDbShellCommand(db.serviceType, db.serviceName, inner, {
    runAsUser: "postgres",
    server: target,
  });
}

/** The engine's data directory as the DB service sees it, or null. */
export async function dataDirectory(
  target: SshTarget,
  db: DbProbeService
): Promise<string | null> {
  if (db.serviceType === "kubernetes") return null;
  const command = dataDirectoryCommand(db, target);
  if (!command) return null;
  return lastLine(await probe(target, command, [db.dbPassword]), /^\/\S/);
}

/** Size of a backup file in the DB service's backup folder, or null. */
export async function backupFileBytes(
  target: SshTarget,
  db: DbProbeService,
  path: string
): Promise<number | null> {
  if (db.serviceType === "kubernetes") return null;
  const command = buildDbShellCommand(
    db.serviceType,
    db.serviceName,
    `stat -c %s -- ${shq(path)}`,
    { runAsUser: dbOsUser(db.dbType), server: target }
  );
  return lastNumber(await probe(target, command, [target.password]));
}

/** Docker's root directory on the host (`docker info`), or null. */
export async function dockerRootDir(target: SshTarget): Promise<string | null> {
  return lastLine(
    await probe(target, "docker info -f '{{.DockerRootDir}}'"),
    /^\/\S*$/
  );
}

/** Backup folder: max(1 GiB, estimated dump); 1 GiB when unknown. */
export function backupNeededBytes(estimate: number | null): number {
  return Math.max(BACKUP_MIN_BYTES, estimate ?? 0);
}

/**
 * Data directory for a restore: max(2 GiB, 3 × a `.gz` file, 1.2 × a `.sql` or
 * `.bak` file); 2 GiB when the file's size is unknown.
 */
export function restoreNeededBytes(
  filename: string,
  fileBytes: number | null
): number {
  if (fileBytes === null) return RESTORE_MIN_BYTES;
  const factor = filename.endsWith(".gz") ? 3 : 1.2;
  return Math.max(RESTORE_MIN_BYTES, Math.ceil(fileBytes * factor));
}

/** Target backup folder of a cross-environment transfer: file + 1 GiB. */
export function transferNeededBytes(fileBytes: number | null): number {
  return (fileBytes ?? 0) + TRANSFER_MARGIN_BYTES;
}
