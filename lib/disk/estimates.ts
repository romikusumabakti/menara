import {
  type DbShellContext,
  dbShellCommand,
  type RemoteCommand,
} from "@/lib/disk/preflight";
import { GiB } from "@/lib/disk/status";
import {
  dbOsUser,
  pgQuoteLiteral,
  sharedDbRole,
  sqlBracketId,
} from "@/lib/jobs/commands";
import {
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

/**
 * A compressed dump (gzip for Postgres/MySQL, BACKUP ... WITH COMPRESSION for
 * SQL Server) takes about 0.3 of the database's size; uncompressed 1.0.
 */
const COMPRESSED_DUMP_FACTOR = 0.3;

/** How the job sees the DB service's files: inside it, as its OS user. */
export function dbShellContext(db: DbProbeService): DbShellContext {
  return {
    serviceType: db.serviceType,
    serviceName: db.serviceName,
    runAsUser: dbOsUser(db.dbType),
  };
}

// The SSH password (sudo -S reads it on stdin) and the DB password are both
// redacted from any failure text.
async function probe(
  target: SshTarget,
  { command, stdin }: RemoteCommand,
  db?: { dbPassword?: string | null }
): Promise<string | null> {
  const known = [target.password, db?.dbPassword].filter(
    (s): s is string => !!s
  );
  try {
    return await executeRemoteCommand(target, command, {
      timeoutMs: PROBE_TIMEOUT_MS,
      ...(stdin === undefined ? {} : { stdin }),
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
): RemoteCommand | null {
  if (db.dbType === "mssql") {
    if (!db.dbPassword) return null;
    // Used pages of the data files (type 0), not their allocated size: a
    // backup holds only used pages, and a mostly empty file must not block
    // it. FILEPROPERTY reads the current database, hence the USE (which
    // fails, so the probe yields null, when the database does not exist).
    const query =
      `SET NOCOUNT ON; USE [${sqlBracketId(database)}]; ` +
      "SELECT CAST(SUM(CAST(FILEPROPERTY(name, 'SpaceUsed') AS BIGINT)) * 8192 AS VARCHAR(32)) " +
      "FROM sys.database_files WHERE type = 0;";
    return {
      command: buildSqlcmdCommand(
        query,
        dbAdminUser(db.dbType, db.dbUser),
        db.dbPassword,
        db.serviceType,
        db.serviceName,
        ["-h", "-1", "-W"]
      ),
    };
  }
  if (db.dbType === "mysql") {
    if (!db.dbPassword) return null;
    const query =
      "SELECT CAST(COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS UNSIGNED) " +
      `FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${mysqlString(database)};`;
    return {
      command: buildMysqlCommand(
        query,
        dbAdminUser(db.dbType, db.dbUser),
        db.dbPassword,
        db.serviceType,
        db.serviceName,
        ["-N", "-B"]
      ),
    };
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
    return dbShellCommand(db.serviceType, db.serviceName, inner, {
      server: target,
    });
  }
  const inner = `psql -X -At -U postgres -d postgres -c ${shq(`SELECT pg_database_size(${pgQuoteLiteral(database)})`)}`;
  return dbShellCommand(db.serviceType, db.serviceName, inner, {
    runAsUser: "postgres",
    server: target,
  });
}

/**
 * Engine-reported size of `database` (Postgres pg_database_size, SQL Server
 * used data pages, MySQL table data + index). Null when unknown, including a
 * database that does not exist on Postgres/SQL Server.
 */
export async function databaseBytes(
  target: SshTarget,
  db: DbProbeService,
  database: string
): Promise<number | null> {
  if (db.serviceType === "kubernetes") return null;
  const command = databaseSizeCommand(db, database, target);
  if (!command) return null;
  return lastNumber(await probe(target, command, db));
}

/**
 * Expected dump size of `database`: its size × 0.3 for a compressed dump,
 * × 1.0 uncompressed. Null when unknown.
 */
export async function estimateDumpBytes(
  target: SshTarget,
  db: DbProbeService,
  database: string,
  compress: boolean
): Promise<number | null> {
  const size = await databaseBytes(target, db, database);
  if (size === null) return null;
  return Math.ceil(size * (compress ? COMPRESSED_DUMP_FACTOR : 1));
}

/** The command printing the engine's data directory, or null when it can't be built. */
export function dataDirectoryCommand(
  db: DbProbeService,
  target: SshTarget
): RemoteCommand | null {
  if (db.dbType === "mssql") {
    if (!db.dbPassword) return null;
    return {
      command: buildSqlcmdCommand(
        "SET NOCOUNT ON; SELECT CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS NVARCHAR(4000));",
        dbAdminUser(db.dbType, db.dbUser),
        db.dbPassword,
        db.serviceType,
        db.serviceName,
        ["-h", "-1", "-W"]
      ),
    };
  }
  if (db.dbType === "mysql") {
    if (!db.dbPassword) return null;
    return {
      command: buildMysqlCommand(
        "SELECT @@datadir;",
        dbAdminUser(db.dbType, db.dbUser),
        db.dbPassword,
        db.serviceType,
        db.serviceName,
        ["-N", "-B"]
      ),
    };
  }
  // A shared binding's role may not read server settings; skip it.
  if (db.dbKind === "shared") return null;
  const inner = `psql -X -At -U postgres -d postgres -c ${shq("SHOW data_directory")}`;
  return dbShellCommand(db.serviceType, db.serviceName, inner, {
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
  return lastLine(await probe(target, command, db), /^\/\S/);
}

/** Size of a backup file in the DB service's backup folder, or null. */
export async function backupFileBytes(
  target: SshTarget,
  db: DbProbeService,
  path: string
): Promise<number | null> {
  if (db.serviceType === "kubernetes") return null;
  const command = dbShellCommand(
    db.serviceType,
    db.serviceName,
    `stat -c %s -- ${shq(path)}`,
    { runAsUser: dbOsUser(db.dbType), server: target }
  );
  return lastNumber(await probe(target, command, db));
}

/** Docker's root directory on the host (`docker info`), or null. */
export async function dockerRootDir(target: SshTarget): Promise<string | null> {
  return lastLine(
    await probe(target, { command: "docker info -f '{{.DockerRootDir}}'" }),
    /^\/\S*$/
  );
}

/** Backup folder: max(1 GiB, estimated dump); 1 GiB when unknown. */
export function backupNeededBytes(estimate: number | null): number {
  return Math.max(BACKUP_MIN_BYTES, estimate ?? 0);
}

/**
 * Data directory for a restore: max(2 GiB, 3 × a `.gz` file or 1.2 × a `.sql`
 * / `.bak` file, minus the current size of the database being replaced, which
 * frees its space); 2 GiB when the file's size is unknown. An unknown current
 * size subtracts nothing.
 */
export function restoreNeededBytes(
  filename: string,
  fileBytes: number | null,
  replacedBytes: number | null = null
): number {
  if (fileBytes === null) return RESTORE_MIN_BYTES;
  const factor = filename.endsWith(".gz") ? 3 : 1.2;
  return Math.max(
    RESTORE_MIN_BYTES,
    Math.ceil(fileBytes * factor) - (replacedBytes ?? 0)
  );
}

/** Target backup folder of a cross-environment transfer: file + 1 GiB. */
export function transferNeededBytes(fileBytes: number | null): number {
  return (fileBytes ?? 0) + TRANSFER_MARGIN_BYTES;
}
