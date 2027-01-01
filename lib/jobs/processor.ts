import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job } from "bullmq";
import { expireStaleApprovals } from "@/lib/approvals/store";
import {
  pruneTemporaryConversations,
  pruneUnsentUploads,
} from "@/lib/assistant/upload-prune";
import {
  deletableBackupFolder,
  deleteBackupsCommand,
  parseBackupListing,
} from "@/lib/backup-listing";
import { upsertBackupRecord } from "@/lib/backups/metadata";
import { postMissedDeployResults } from "@/lib/chat/deploy-messages";
import { sweepChatFiles } from "@/lib/chat/files";
import { sweepChatNotices } from "@/lib/chat/notices";
import type { EnvironmentWithServers } from "@/lib/db/schema";
import { forgetDatabaseGrantsAt } from "@/lib/db-client/grants";
import { revokeMysqlDatabaseGrants } from "@/lib/db-client/provision";
import { dbLocationMatches } from "@/lib/db-location";
import {
  type DbLocation,
  dbLocationOf,
  deletePreviousCopy,
  getPreviousCopy,
  previousCopyRunSucceeded,
  previousCopySource,
  recordedSwapCopies,
  renamePreviousCopyDatabase,
} from "@/lib/db-restore/copies";
import {
  databaseIsPreviousCopy,
  previousCopyExists,
  previousCopyNotFound,
  previousCopyStale,
  restoreNeedsReview,
} from "@/lib/db-restore/errors";
import {
  databaseLocationLockKey,
  type LocationLock,
  withWorkerLocationLock,
} from "@/lib/db-restore/lock";
import {
  isReservedFor,
  parseRestoreArtifact,
  safetyDumpFilename,
} from "@/lib/db-restore/names";
import { DATABASE_RUN_CLAIM } from "@/lib/db-restore/runs";
import { sweepExpiredLocks } from "@/lib/deploy/lock-release";
import { getRunActor } from "@/lib/deploy/repository";
import { DiskFullError } from "@/lib/disk/errors";
import {
  backupFileBytes,
  backupNeededBytes,
  dataDirectory,
  dbShellContext,
  estimateDumpBytes,
  MOCK_TIME_NEEDED_BYTES,
  restoreNeededBytes,
  transferNeededBytes,
} from "@/lib/disk/estimates";
import { checkAllServersDisk, recordMeasuredDisk } from "@/lib/disk/monitor";
import { ensureFreeSpace, type FreeSpaceCheck } from "@/lib/disk/preflight";
import { loadEnvironmentWithServers } from "@/lib/environments";
import { checkAllEnvironmentsHealth } from "@/lib/health/monitor";
import { updateEnvironmentHealth } from "@/lib/health/repository";
import { clearStopped, markStopped } from "@/lib/health/status";
import { runInstanceBackup } from "@/lib/instance-backup/archive";
import {
  copyAttachments,
  enqueueAttachmentCopy,
  shouldStartAttachmentCopy,
} from "@/lib/jira/attachment-copy";
import {
  backfillChangelog,
  enqueueChangelogBackfill,
  shouldStartChangelogBackfill,
} from "@/lib/jira/changelog-backfill";
import {
  failStuckCommentPushes,
  pushComment,
  pushIssue,
} from "@/lib/jira/push";
import { pullProject, syncIssueById } from "@/lib/jira/sync";
import { CodedRunFailure } from "@/lib/jobs/coded-run-failure";
import {
  buildExtractCommand,
  buildPlaceCommand,
  buildRemovePlacedCommand,
  dbBackupExtensionPattern,
  dbOsUser,
  dockerMountsCommand,
  isOnMount,
  mssqlBackupQuery,
  mssqlCreateDatabaseQuery,
  mssqlDropDatabaseQuery,
  mssqlRenameDatabaseQuery,
  mysqlBackupPipeline,
  mysqlCreateDatabaseQuery,
  mysqlDatabaseExistsQuery,
  mysqlDropDatabaseQuery,
  mysqlRecreateDatabaseQuery,
  mysqlRenameDatabasePipeline,
  mysqlRestorePipeline,
  pgBackupPipeline,
  pgCreateDatabaseQuery,
  pgDropDatabaseQuery,
  pgPsqlPipeline,
  pgRenameDatabaseQuery,
  pgSharedBackupPipeline,
  pgSharedRestorePipeline,
  sharedDbRole,
} from "@/lib/jobs/commands";
import { handleDeploy } from "@/lib/jobs/deploy";
import { diskFullFrom, failRunFrom } from "@/lib/jobs/fail-run";
import { migrateLegacyPayload } from "@/lib/jobs/legacy-payload";
import { parseJobPayload } from "@/lib/jobs/payloads";
import {
  deleteSwapCopy,
  renameWithSwapCopy,
  undoBySwap,
} from "@/lib/jobs/previous-copy";
import { runProvisioning } from "@/lib/jobs/provision";
import { handlePrepareRelease } from "@/lib/jobs/release";
import {
  type DumpContext,
  restoreWithSafetyDump,
} from "@/lib/jobs/restore-dump";
import {
  listDatabases,
  restoreBySwap,
  type SwapContext,
} from "@/lib/jobs/restore-swap";
import { runTeardown } from "@/lib/jobs/teardown";
import { privileged } from "@/lib/privileged";
import { syncAll as syncProxmox } from "@/lib/proxmox/sync";
import {
  DISK_CHECK_LOCK_KEY,
  DISK_CHECK_LOCK_TTL_MS,
  HEALTH_CHECK_LOCK_KEY,
  HEALTH_CHECK_LOCK_TTL_MS,
  type JobMap,
  type JobName,
  PROXMOX_SYNC_LOCK_KEY,
  PROXMOX_SYNC_LOCK_TTL_MS,
  runExclusive,
} from "@/lib/queue";
import {
  appendRunOutput,
  claimRun,
  completeRun,
  failRun,
} from "@/lib/run-progress";
import {
  backendService,
  buildControlCommand,
  buildDbShellCommand,
  buildMysqlCommand,
  buildSqlcmdCommand,
  type DatabaseType,
  dbAdminUser,
  dbConfig,
  findService,
  getServiceConfig,
  hasService,
} from "@/lib/services";
import { shq } from "@/lib/sh";
import {
  downloadRemoteFile,
  executeRemoteCommand,
  uploadRemoteFile,
} from "@/lib/ssh";
import { type SshTarget, sshTarget } from "@/lib/ssh-connect";
import { deleteStaleDrafts } from "@/server/services/comment-attachments";
import { pruneEnvironmentArchives } from "@/server/services/environment-archives";
import { runInstanceUpdateCheck } from "@/server/services/instance-updates";
import { runKeyJob } from "@/server/services/server-key-jobs";

// Bound for worker steps that move a whole database: dump, recreate, load, and
// staging a dump file across hosts. Their run time grows with the data, so the
// 10s default (sized for page renders) failed healthy restores as soon as the
// load crossed it. Generous enough for any real dump, still finite so a wedged
// psql or sqlcmd can't hold a worker slot forever.
const DATA_COMMAND_TIMEOUT_MS = 30 * 60_000;

// Appends a step's label to the run output before running it, and on failure
// logs `✗ label — message` then re-throws so the handler's catch marks the
// run failed. (The old Inngest version wrapped each call in step.run for
// durable memoization; jobs run with attempts: 1, so a plain call suffices.)
async function tracked<T>(
  runId: string,
  label: string,
  fn: () => Promise<T>
): Promise<T> {
  await appendRunOutput(runId, label);
  try {
    return await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await appendRunOutput(runId, `✗ ${label} — ${message}`);
    throw err;
  }
}

// The db-service fields the TCP-authenticating engines need. sqlcmd and the
// MySQL client both log in with the configured admin account, so a missing
// password is a configuration error worth naming as one instead of letting the
// client fail with a generic "access denied".
type DbAuth = { user: string; password: string };

function dbAuth(
  db: {
    dbType: DatabaseType;
    dbUser: string | null;
    dbPassword: string | null;
  },
  operation: string
): DbAuth {
  if (!db.dbPassword) {
    throw new Error(
      `Environment dbPassword is required for ${db.dbType} ${operation}`
    );
  }
  return {
    user: dbAdminUser(db.dbType, db.dbUser),
    password: db.dbPassword,
  };
}

// What the backup step is about to run, for the run log.
const DUMP_TOOL: Record<DatabaseType, string> = {
  postgres: "pg_dump",
  mssql: "BACKUP DATABASE",
  mysql: "mysqldump",
};

// The 15-minute disk sweep, skipped while an earlier one still runs (one that
// outlasted the interval, or one on another worker).
async function runDiskCheck(): Promise<void> {
  const ran = await runExclusive(
    DISK_CHECK_LOCK_KEY,
    DISK_CHECK_LOCK_TTL_MS,
    checkAllServersDisk
  );
  if (!ran)
    console.info("Disk check skipped: the previous one is still running");
}

// The 5-minute environment health sweep, skipped while an earlier one still
// runs.
export async function runHealthCheck(): Promise<void> {
  const ran = await runExclusive(
    HEALTH_CHECK_LOCK_KEY,
    HEALTH_CHECK_LOCK_TTL_MS,
    checkAllEnvironmentsHealth
  );
  if (!ran)
    console.info("Health check skipped: the previous one is still running");
}

// The one-minute Proxmox inventory sync, skipped while another one (or a
// "Sync now") still runs.
async function runProxmoxSync(): Promise<void> {
  const ran = await runExclusive(
    PROXMOX_SYNC_LOCK_KEY,
    PROXMOX_SYNC_LOCK_TTL_MS,
    async () => {
      await syncProxmox();
    }
  );
  if (!ran)
    console.info("Proxmox sync skipped: the previous one is still running");
}

export async function handleCreateDatabaseBackup(
  data: JobMap["db/backup.requested"]
): Promise<{ success: true; filename: string }> {
  const { runId, compress, environmentId, database, note } = data;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error(`Environment ${environmentId} not found`);
  const useCompression = compress ?? true;
  const db = dbConfig(environment);
  // Fall back to the environment's configured database when no explicit target is
  // sent (backups of the "default database"). The action layer has already
  // validated any non-default `database` against databaseNameSchema.
  const dbName = database ?? db.dbName;

  const credentials = { ...sshTarget(db.server), run: runId };

  try {
    await checkBackupSpace(runId, credentials, db, dbName, useCompression);

    await tracked(runId, "Ensuring backup directory exists", async () => {
      // Run as the DB's OS user so the directory ends up owned by the
      // process that later writes into it: pg_dump runs as `postgres`,
      // SQL Server's BACKUP DATABASE writes the .bak file from the `mssql`
      // server process, and mysqldump is invoked as `mysql`. No-op
      // `runAsUser` for docker/kubernetes — the exec wrapper already enters
      // the container.
      const runAsUser = dbOsUser(db.dbType);
      const mkdirCmd = buildDbShellCommand(
        db.serviceType,
        db.serviceName,
        `mkdir -p ${shq(db.dbBackupPath)}`,
        { runAsUser, server: credentials }
      );
      await executeRemoteCommand(credentials, mkdirCmd);
    });

    if (db.serviceType === "docker") {
      await warnIfBackupPathUnmounted(
        runId,
        credentials,
        db.serviceName,
        db.dbBackupPath
      );
    }

    const filename = await tracked(
      runId,
      `Running ${DUMP_TOOL[db.dbType]} for ${dbName}${useCompression ? "" : " (uncompressed)"}`,
      async () => {
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        if (db.dbType === "mssql") {
          return await runMssqlBackup(
            environment,
            dbName,
            ts,
            credentials,
            useCompression
          );
        }
        if (db.dbType === "mysql") {
          return await runMysqlBackup(
            environment,
            dbName,
            ts,
            credentials,
            useCompression
          );
        }
        return await runPostgresBackup(
          environment,
          dbName,
          ts,
          credentials,
          useCompression
        );
      }
    );

    await recordBackup(runId, credentials, db, {
      environmentId,
      filename,
      dbName,
      note,
    });
    await appendRunOutput(runId, `✓ Backup file created: ${filename}`);
    await completeRun(runId);

    return { success: true, filename };
  } catch (err) {
    await failRunFrom(runId, err, credentials);
    throw err;
  }
}

// Store what Menara knows about the finished backup. Best effort: the file is
// already in place, so a failure here is logged on the run, never fatal.
async function recordBackup(
  runId: string,
  credentials: SshTarget,
  db: DbService,
  backup: {
    environmentId: string;
    filename: string;
    dbName: string;
    note: string | undefined;
  }
): Promise<void> {
  try {
    const sizeBytes = await backupFileBytes(
      credentials,
      db,
      `${db.dbBackupPath}/${backup.filename}`
    ).catch(() => null);
    const actor = await getRunActor(runId);
    await upsertBackupRecord({
      environmentId: backup.environmentId,
      fileName: backup.filename,
      databaseName: backup.dbName,
      sizeBytes,
      createdById: actor?.userId ?? null,
      runId,
      note: backup.note ?? null,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await appendRunOutput(
      runId,
      `⚠ Could not record the backup details: ${message}`
    );
  }
}

type DbService = ReturnType<
  typeof dbConfig<EnvironmentWithServers["services"][number]>
>;

const runLog = (runId: string) => (line: string) =>
  appendRunOutput(runId, line);

// The backup folder needs room for the dump: max(1 GiB, estimated size).
async function checkBackupSpace(
  runId: string,
  credentials: SshTarget,
  db: DbService,
  database: string,
  compress: boolean
): Promise<void> {
  const estimate =
    db.serviceType === "kubernetes"
      ? null
      : await estimateDumpBytes(credentials, db, database, compress);
  if (estimate === null && db.serviceType !== "kubernetes") {
    await appendRunOutput(
      runId,
      `⚠ Could not read the size of ${database}; assuming the 1 GiB minimum`
    );
  }
  await ensureFreeSpace(
    credentials,
    [
      {
        path: db.dbBackupPath,
        neededBytes: backupNeededBytes(estimate),
        inside: dbShellContext(db),
      },
    ],
    runLog(runId),
    recordMeasuredDisk(credentials)
  );
}

// A Docker backup path that isn't on a bind mount or volume lives in the
// container's writable layer, so every backup there silently disappears the
// next time the container is recreated (e.g. `docker compose down && up` on
// deploy). Only warns: some containers keep their data in that layer too, and
// a backup there is still useful while the container lives. Best effort — a
// failed inspect must not fail the backup itself.
async function warnIfBackupPathUnmounted(
  runId: string,
  credentials: SshTarget,
  container: string,
  backupPath: string
): Promise<void> {
  try {
    const mounts = await executeRemoteCommand(
      credentials,
      dockerMountsCommand(container)
    );
    if (isOnMount(backupPath, mounts.split("\n"))) return;
    await appendRunOutput(
      runId,
      `⚠ ${backupPath} is not on a volume or bind mount of container ${container}; ` +
        "this backup will be lost when the container is recreated. " +
        "Point the backup path at a mounted directory in the environment settings."
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await appendRunOutput(
      runId,
      `⚠ Could not check the mounts of container ${container}: ${message}`
    );
  }
}

async function runPostgresBackup(
  environment: EnvironmentWithServers,
  database: string,
  ts: string,
  credentials: SshTarget,
  compress: boolean
): Promise<string> {
  const db = dbConfig(environment);
  const fname = compress ? `${database}_${ts}.sql.gz` : `${database}_${ts}.sql`;
  const target = `${db.dbBackupPath}/${fname}`;
  await executeRemoteCommand(
    credentials,
    dumpCommand(db, database, target, compress, credentials),
    DATA_COMMAND_TIMEOUT_MS
  );
  return fname;
}

// The remote command that dumps `database` of a PostgreSQL or MySQL service
// to `target` (written as `<target>.partial`, moved into place when
// complete). Backups and a restore's safety dump share it.
function dumpCommand(
  db: DbService,
  database: string,
  target: string,
  compress: boolean,
  credentials: SshTarget
): string {
  if (db.dbType === "mysql") {
    const auth = dbAuth(db, "backups (mysqldump needs it)");
    const inner = mysqlBackupPipeline(
      database,
      target,
      compress,
      auth.user,
      auth.password
    );
    // `runAsUser` here is about the FILESYSTEM, not the login: mysqldump
    // writes client-side, so it must run as the user owning the backup
    // directory. The database login itself is the TCP one built into the
    // pipeline.
    return buildDbShellCommand(db.serviceType, db.serviceName, inner, {
      runAsUser: dbOsUser(db.dbType),
      server: credentials,
    });
  }
  // A shared binding dumps as its own role, never as postgres (see
  // pgSharedBackupPipeline); the stored service decides, not the payload.
  const inner =
    db.dbKind === "shared"
      ? pgSharedBackupPipeline(database, sharedDbRole(db), target, compress)
      : pgBackupPipeline(database, target, compress);
  // `runAsUser: "postgres"` satisfies systemd-postgres peer auth (and is a
  // no-op for docker/kubernetes, which already enter the container as the
  // appropriate user).
  return buildDbShellCommand(db.serviceType, db.serviceName, inner, {
    runAsUser: "postgres",
    server: credentials,
  });
}

async function runMssqlBackup(
  environment: EnvironmentWithServers,
  database: string,
  ts: string,
  credentials: SshTarget,
  compress: boolean
): Promise<string> {
  const db = dbConfig(environment);
  const auth = dbAuth(db, "backups (sqlcmd needs it)");
  const fname = `${database}_${ts}.bak`;
  const target = `${db.dbBackupPath}/${fname}`;
  const query = mssqlBackupQuery(database, target, compress);
  // Pipe the SQL into sqlcmd via stdin so the query (which contains quotes and
  // brackets) doesn't have to survive shell parsing. `-C` trusts the server
  // cert (required by mssql-tools18 against the default self-signed cert).
  // `-r0` routes severity ≥11 messages to stderr so failures surface in the
  // SSH error path instead of being silently swallowed on stdout.
  const cmd = buildSqlcmdCommand(
    query,
    auth.user,
    auth.password,
    db.serviceType,
    db.serviceName
  );
  await executeRemoteCommand(credentials, cmd, DATA_COMMAND_TIMEOUT_MS);
  return fname;
}

async function runMysqlBackup(
  environment: EnvironmentWithServers,
  database: string,
  ts: string,
  credentials: SshTarget,
  compress: boolean
): Promise<string> {
  const db = dbConfig(environment);
  // mysqldump emits a plain SQL script, so the filenames match Postgres'.
  const fname = compress ? `${database}_${ts}.sql.gz` : `${database}_${ts}.sql`;
  const target = `${db.dbBackupPath}/${fname}`;
  await executeRemoteCommand(
    credentials,
    dumpCommand(db, database, target, compress, credentials),
    DATA_COMMAND_TIMEOUT_MS
  );
  return fname;
}

/**
 * The refusal for a job that needs the environment's backend service when it
 * has none (an environment may have no services at all): coded, so the run
 * is worded from `runErrors.noBackendService`.
 */
function noBackendService(environment: { name: string }): CodedRunFailure {
  return new CodedRunFailure(
    "noBackendService",
    {},
    `Environment ${environment.name} has no backend service`
  );
}

/** The backend service, or the run failed with noBackendService. */
async function backendOrFailRun(
  environment: EnvironmentWithServers,
  runId: string
) {
  const backend = findService(environment, "backend");
  if (backend) return backend;
  const err = noBackendService(environment);
  await failRunFrom(runId, err);
  throw err;
}

async function handleMockEnvironmentTimeLegacy(
  data: JobMap["environment/mock-time.legacy"]
): Promise<{ success: true; mockedAt: string }> {
  const { environmentId, mockedAt, runId } = data;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error(`Environment ${environmentId} not found`);
  const backend = await backendOrFailRun(environment, runId);

  const credentials = { ...sshTarget(backend.server), run: runId };

  // `date -s` expects "YYYY-MM-DD HH:MM:SS"; convert from ISO so the shell
  // gets a clean argument and we don't depend on the remote host's locale.
  const d = new Date(mockedAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateArg = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(
    d.getUTCDate()
  )} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(
    d.getUTCSeconds()
  )}`;

  // Root by the server's privilege mode (lib/privileged): in sudo-password
  // mode the password goes to `sudo -S` on stdin, shell-quoted so a password
  // containing single quotes or shell metacharacters can't break the command
  // (or, worse, become a command injection).
  const sudo = (cmd: string) => privileged(cmd, credentials);

  // Set once the server is touched: a refusal before that leaves it as it was.
  let touched = false;
  try {
    // The backend restarts at the end and must be able to start again.
    if (backend.serviceType === "kubernetes") {
      await appendRunOutput(
        runId,
        "⚠ Free space not checked: Kubernetes services are skipped"
      );
    } else {
      await ensureFreeSpace(
        credentials,
        [{ path: "/", neededBytes: MOCK_TIME_NEEDED_BYTES }],
        runLog(runId),
        recordMeasuredDisk(credentials)
      );
    }

    touched = true;
    await tracked(runId, "Disabling NTP on backend server", async () => {
      // Stops the time daemon from reverting our manual override mid-test.
      // `timedatectl set-ntp false` errors with "NTP not supported" when no
      // NTP unit is registered (e.g. chronyd disabled, no timesyncd) — that
      // just means there is nothing to revert our clock, so swallow it. Also
      // stop the daemons directly to cover a running-but-unregistered one.
      await executeRemoteCommand(
        credentials,
        sudo(
          "timedatectl set-ntp false 2>/dev/null; " +
            "systemctl stop chronyd systemd-timesyncd 2>/dev/null; true"
        )
      );
    });

    await tracked(runId, `Setting system time to ${dateArg} UTC`, async () => {
      await executeRemoteCommand(
        credentials,
        sudo(`date -u -s ${shq(dateArg)}`)
      );
    });

    await tracked(
      runId,
      `Restarting backend service ${backend.serviceName}`,
      async () => {
        const cmd = buildControlCommand(
          backend.serviceType,
          backend.serviceName,
          "restart",
          credentials
        );
        // Service restart waits for the unit to report started — can exceed the
        // default 10s. Allow 60s so a slow-but-healthy restart isn't killed.
        await executeRemoteCommand(credentials, cmd, 60000);
      }
    );

    await appendRunOutput(runId, "✓ Mock-time complete");
    await completeRun(runId);

    return { success: true, mockedAt };
  } catch (err) {
    // Heads-up for the operator: by the time we reach here, NTP is off and
    // the system clock may already be set. The server is in an inconsistent
    // state until someone re-enables NTP — surface that in the run log so
    // it's obvious from the UI without digging into the failure.
    if (touched) {
      await appendRunOutput(
        runId,
        "⚠ Backend server may be in inconsistent state — NTP disabled and time potentially overridden. " +
          "To recover, run `sudo timedatectl set-ntp true` on the backend server."
      );
    }
    await failRunFrom(runId, err, credentials);
    throw err;
  }
}

async function handleMockEnvironmentTimeResetLegacy(
  data: JobMap["environment/mock-time.reset-legacy"]
): Promise<{ success: true }> {
  const { environmentId, runId } = data;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error(`Environment ${environmentId} not found`);
  const backend = await backendOrFailRun(environment, runId);

  const credentials = { ...sshTarget(backend.server), run: runId };

  const sudo = (cmd: string) => privileged(cmd, credentials);

  try {
    await tracked(runId, "Re-enabling NTP on backend server", async () => {
      // Mirror disable-ntp: `set-ntp true` fails with "NTP not supported"
      // on hosts with no registered NTP unit. Start chronyd directly there
      // so the clock can resync; keep the step green either way.
      await executeRemoteCommand(
        credentials,
        sudo(
          "timedatectl set-ntp true 2>/dev/null; " +
            "systemctl start chronyd systemd-timesyncd 2>/dev/null; true"
        )
      );
    });

    // Force an immediate resync. NTP just re-enables polling — without a
    // restart, the host can sit on the mocked time for a polling interval.
    // Try systemd-timesyncd and chronyd; `|| true` keeps the step green when
    // only one of them is installed.
    await tracked(runId, "Forcing immediate clock sync", async () => {
      await executeRemoteCommand(
        credentials,
        sudo(
          "systemctl restart systemd-timesyncd 2>/dev/null || systemctl restart chronyd 2>/dev/null || true"
        )
      );
    });

    await tracked(
      runId,
      `Restarting backend service ${backend.serviceName}`,
      async () => {
        const cmd = buildControlCommand(
          backend.serviceType,
          backend.serviceName,
          "restart",
          credentials
        );
        // Service restart waits for the unit to report started — can exceed the
        // default 10s. Allow 60s so a slow-but-healthy restart isn't killed.
        await executeRemoteCommand(credentials, cmd, 60000);
      }
    );

    await appendRunOutput(runId, "✓ Clock reset complete");
    await completeRun(runId);

    return { success: true };
  } catch (err) {
    await failRunFrom(runId, err, credentials);
    throw err;
  }
}

// --- Cross-server restore transfer ----------------------------------------
// When the source backup lives on a different DB server/service than the
// restore target (only the dbType matches), the file must be physically copied
// into the target's backup dir before the normal restore can read it. The move
// hops through Menara: extract the source file into an SSH-owned temp on the
// source host, SFTP it down to Menara, SFTP it up to the target host, then
// place it into the target's backup dir with the DB user's ownership. Streaming
// host-to-host directly isn't possible (SFTP is per-connection), and passing
// the bytes through a shell would collide with `sudo -S`'s stdin (in
// sudo-password mode).

// Best-effort side effect (temp cleanup) — logs and swallows so a failed
// cleanup never masks the real restore outcome.
async function ignoreErrors(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    console.error("Restore transfer cleanup failed:", err);
  }
}

// Stage `filename` from `sourceEnvironment`'s backup dir into `targetProject`'s
// backup dir (different host/service). Returns a cleanup that removes the placed
// file after the restore is done. Throws (with temps cleaned up) on any failure.
async function transferBackupToTarget(
  sourceEnvironment: EnvironmentWithServers,
  targetProject: EnvironmentWithServers,
  filename: string,
  // The restore's run: its connections are made for it, and it names the
  // temp files.
  runId: string
): Promise<() => Promise<void>> {
  const stamp = runId;
  const sourceDb = dbConfig(sourceEnvironment);
  const targetDb = dbConfig(targetProject);
  const srcCreds = { ...sshTarget(sourceDb.server), run: runId };
  const dstCreds = { ...sshTarget(targetDb.server), run: runId };
  const srcHostTmp = `/tmp/menara-restore-src-${stamp}`;
  const dstHostTmp = `/tmp/menara-restore-dst-${stamp}`;
  const localTmp = join(tmpdir(), `menara-restore-${stamp}`);
  const sourceFile = `${sourceDb.dbBackupPath}/${filename}`;
  const dst = `${targetDb.dbBackupPath}/${filename}`;

  // Ensure the target backup dir exists before placing into it.
  await executeRemoteCommand(
    dstCreds,
    buildDbShellCommand(
      targetDb.serviceType,
      targetDb.serviceName,
      `mkdir -p ${shq(targetDb.dbBackupPath)}`,
      {
        runAsUser: dbOsUser(targetDb.dbType),
        server: dstCreds,
      }
    )
  );

  await executeRemoteCommand(
    srcCreds,
    buildExtractCommand(sourceEnvironment, sourceFile, srcHostTmp),
    DATA_COMMAND_TIMEOUT_MS
  ).catch(async (err) => {
    // A full disk here is the source server's, not the restore target's.
    throw await diskFullFrom(err, srcCreds);
  });
  try {
    await downloadRemoteFile(srcCreds, srcHostTmp, localTmp);
    await uploadRemoteFile(dstCreds, localTmp, dstHostTmp);
    await executeRemoteCommand(
      dstCreds,
      buildPlaceCommand(targetProject, dstHostTmp, dst),
      DATA_COMMAND_TIMEOUT_MS
    );
  } finally {
    // Drop the transient temps on both hosts and Menara regardless of
    // outcome; the placed backup file is cleaned separately after the restore.
    await ignoreErrors(() =>
      executeRemoteCommand(srcCreds, `rm -f ${shq(srcHostTmp)}`)
    );
    await ignoreErrors(() =>
      executeRemoteCommand(dstCreds, `rm -f ${shq(dstHostTmp)}`)
    );
    await ignoreErrors(() => fs.rm(localTmp, { force: true }));
  }

  return async () => {
    await ignoreErrors(() =>
      executeRemoteCommand(
        dstCreds,
        buildRemovePlacedCommand(targetProject, dst)
      )
    );
  };
}

async function handleRestoreDatabaseBackup(
  data: JobMap["db/restore.requested"]
): Promise<{ success: true; restored: string }> {
  const {
    environmentId,
    filename,
    runId,
    restartBackend,
    database,
    sourceEnvironmentId,
    sourceFolder,
    expectAbsent,
  } = data;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error(`Environment ${environmentId} not found`);
  const db = dbConfig(environment);
  // Restore target — the configured database unless the picker sent another
  // one (already validated by the action layer).
  const dbName = database ?? db.dbName;
  const credentials = { ...sshTarget(db.server), run: runId };

  // Optional cross-environment source: read the backup from another environment.
  // - Same DB location (server + service + type): read its `dbBackupPath`
  //   directly — the target's DB server already reaches that path.
  // - Same dbType but different server/service: physically stage the file into
  //   the target's backup dir first (see transferBackupToTarget). Re-validate
  //   the dbType match here (defense in depth — the action already checked).
  let backupPath = db.dbBackupPath;
  let cleanupTransfer: (() => Promise<void>) | null = null;
  try {
    if (!filename) throw new Error("Filename is required");
    // Refused before the database is touched: the restart could not run.
    if (restartBackend && !hasService(environment, "backend")) {
      throw noBackendService(environment);
    }

    // Set when the file must be copied over from another DB location.
    let transferFrom: EnvironmentWithServers | null = null;
    if (sourceFolder !== undefined) {
      // The Undo of a safety dump: the file is in the folder recorded for
      // it, on this database's own server (checked against the record
      // under the location lock below).
      if (sourceEnvironmentId && sourceEnvironmentId !== environmentId) {
        throw new Error("A recorded source folder takes no source environment");
      }
      const folder = deletableBackupFolder(sourceFolder);
      if (!folder || !restoresWithSafetyDump(db)) {
        throw new Error(`${sourceFolder} is not a folder Menara restores from`);
      }
      backupPath = folder;
    } else if (sourceEnvironmentId && sourceEnvironmentId !== environmentId) {
      const sourceEnvironment =
        await loadEnvironmentWithServers(sourceEnvironmentId);
      if (!sourceEnvironment) {
        throw new Error(`Source environment ${sourceEnvironmentId} not found`);
      }
      const sourceDb = dbConfig(sourceEnvironment);
      if (sourceDb.dbType !== db.dbType) {
        throw new Error(
          "Source environment database type does not match the target"
        );
      }
      if (
        dbLocationMatches(
          {
            serverId: sourceDb.serverId,
            serviceType: sourceDb.serviceType,
            serviceName: sourceDb.serviceName,
            dbType: sourceDb.dbType,
          },
          {
            serverId: db.serverId,
            serviceType: db.serviceType,
            serviceName: db.serviceName,
            dbType: db.dbType,
          }
        )
      ) {
        backupPath = sourceDb.dbBackupPath;
      } else {
        transferFrom = sourceEnvironment;
      }
    }

    await checkRestoreSpace(
      runId,
      credentials,
      db,
      dbName,
      filename,
      backupPath,
      transferFrom
    );

    if (transferFrom) {
      const sourceEnvironment = transferFrom;
      cleanupTransfer = await tracked(
        runId,
        `Transferring backup from ${sourceEnvironment.name}`,
        () =>
          transferBackupToTarget(
            sourceEnvironment,
            environment,
            filename,
            runId
          )
      );
      // File now lives under `filename` in the target's own backup dir.
      backupPath = db.dbBackupPath;
    }
    const source = `${backupPath}/${filename}`;

    if (
      db.dbType === "mssql" ||
      (db.dbType === "postgres" && db.dbKind !== "shared")
    ) {
      // Load next to the live database and swap it in (lib/jobs/restore-swap):
      // a failed load never touches it, and it is kept as the previous copy.
      // The location lock keeps any other restore, undo or delete of this
      // database out for the whole run, leftover cleanup included.
      const actor = await getRunActor(runId).catch(() => null);
      const engine = db.dbType;
      await withWorkerLocationLock(dbLocationOf(db), engine, dbName, (lock) =>
        restoreBySwap(
          swapContext(db, credentials, runId, actor?.userId ?? null, lock),
          { engine, d: dbName, filename, source, expectAbsent }
        )
      );
    } else {
      // MySQL cannot rename a database and a shared binding's role cannot
      // create one, so these still restore in place — after saving D as a
      // safety dump in the backup folder, kept as the previous copy
      // (lib/jobs/restore-dump). The location lock covers the whole run.
      const restoreInPlace =
        db.dbType === "postgres"
          ? // A shared database is never dropped or recreated, and the dump
            // is replayed as the binding's role (see pgSharedRestorePipeline).
            () =>
              tracked(runId, `Restoring ${dbName} from ${filename}`, () =>
                runPostgresSharedRestore(
                  environment,
                  dbName,
                  filename,
                  source,
                  credentials
                )
              )
          : // MySQL loads a SQL script into an empty database, so it drops
            // and recreates the target first.
            async () => {
              await tracked(
                runId,
                `Dropping and recreating ${dbName}`,
                async () => {
                  await runMysqlRecreateDatabase(
                    environment,
                    dbName,
                    credentials
                  );
                }
              );
              await tracked(runId, `Restoring from ${filename}`, async () => {
                await runMysqlRestore(
                  environment,
                  dbName,
                  filename,
                  source,
                  credentials
                );
              });
            };
      const actor = await getRunActor(runId).catch(() => null);
      await withWorkerLocationLock(
        dbLocationOf(db),
        db.dbType,
        dbName,
        async (lock) => {
          const ctx = dumpContext(db, dbName, credentials, runId, {
            restoredBy: actor?.userId ?? null,
            lock,
            restoreInPlace,
          });
          if (sourceFolder !== undefined) {
            await requireRecordedSafetyDump(ctx, dbName, filename, backupPath);
          }
          return await restoreWithSafetyDump(ctx, {
            engine: db.dbType,
            d: dbName,
            filename,
            undo: sourceFolder !== undefined,
            expectAbsent,
          });
        }
      );
    }

    // Optional follow-up: restart backend so it picks up the fresh DB state
    // (drops stale connections, clears in-memory caches). Runs against the
    // backend server's credentials, not the DB server's.
    if (restartBackend) {
      const backend = backendService(environment);
      await tracked(
        runId,
        `Restarting backend ${backend.serviceName}`,
        async () => {
          const backendCreds = { ...sshTarget(backend.server), run: runId };
          const cmd = buildControlCommand(
            backend.serviceType,
            backend.serviceName,
            "restart",
            backendCreds
          );
          // Service restart waits for the unit to report started — can exceed
          // the default 10s. Allow 60s so a slow-but-healthy restart isn't
          // killed (was the cause of the SSH-timeout restore failures).
          await executeRemoteCommand(backendCreds, cmd, 60000).catch(
            async (err) => {
              throw await diskFullFrom(err, backendCreds);
            }
          );
        }
      );
    }

    await appendRunOutput(runId, `✓ Restore complete (${filename})`);
    await completeRun(runId);

    return { success: true, restored: filename };
  } catch (err) {
    await failRunFrom(runId, err, credentials);
    throw err;
  } finally {
    // Remove the staged copy from the target's backup dir (cross-server source
    // only). Best-effort: never let cleanup change the run's outcome.
    if (cleanupTransfer) await cleanupTransfer();
    await forgetDbClientGrants(db, [dbName]);
  }
}

/**
 * MySQL keeps database rights by name: after a drop (or the drop that ends
 * a rename) the DB client's logins would still hold them on the old name,
 * and on any database made under it later. Revokes them; a failure is
 * logged in the run, never fails it (the database change itself is done).
 */
async function revokeDbClientRightsOn(
  db: DbService,
  runId: string,
  database: string
): Promise<void> {
  if (db.dbType !== "mysql") return;
  try {
    await revokeMysqlDatabaseGrants(db, {
      database,
      fullLogin: db.dbClientLogin ?? null,
      dataLogin: db.dbClientDataLogin ?? null,
      readLogin: db.assistantDbLogin ?? null,
    });
  } catch (err) {
    // Redacted by the provisioning runner.
    const reason = err instanceof Error ? err.message : String(err);
    await appendRunOutput(
      runId,
      `⚠ The DB client's rights could not be revoked on ${database}: ${reason}`
    );
  }
}

/**
 * Forgets the DB client's grant records (lib/db-client/grants) of the
 * databases a job restored, swapped back, renamed or dropped, whatever its
 * outcome: their rights may be gone, and the next open in the DB client
 * grants again. Best effort.
 */
async function forgetDbClientGrants(
  db: DbService,
  databases: (string | null | undefined)[]
): Promise<void> {
  try {
    await forgetDatabaseGrantsAt(
      { serverId: db.serverId, serviceName: db.serviceName },
      databases.filter((d): d is string => Boolean(d))
    );
  } catch (err) {
    console.error("Forgetting the DB client's grants failed:", err);
  }
}

// The engine's reads of the server during a swap restore (database lists,
// sizes) are quick; the steps that move or drop data get the long bound.
const SWAP_READ_TIMEOUT_MS = 60_000;

// How restoreBySwap reaches this database service: PostgreSQL as the postgres
// OS user, SQL Server through sqlcmd with the configured admin login.
function swapContext(
  db: DbService,
  credentials: SshTarget,
  runId: string,
  restoredBy: string | null,
  lock: LocationLock
): SwapContext {
  const loc = dbLocationOf(db);
  return {
    runId,
    loc,
    restoredBy,
    assistantLogin:
      db.dbType === "mssql" ? (db.assistantDbLogin ?? null) : null,
    dbClientLogin: db.dbType === "mssql" ? (db.dbClientLogin ?? null) : null,
    dbClientDataLogin:
      db.dbType === "mssql" ? (db.dbClientDataLogin ?? null) : null,
    assertLockHeld: lock.assertHeld,
    log: runLog(runId),
    step: (label, fn) => tracked(runId, label, fn),
    exec: async (cmd, opts) => {
      const timeout = opts?.long
        ? DATA_COMMAND_TIMEOUT_MS
        : SWAP_READ_TIMEOUT_MS;
      if (cmd.kind === "pg") {
        const command = buildDbShellCommand(
          db.serviceType,
          db.serviceName,
          cmd.inner,
          { runAsUser: "postgres", server: credentials }
        );
        return await executeRemoteCommand(credentials, command, timeout);
      }
      const auth = dbAuth(db, "restores (sqlcmd needs it)");
      const command = buildSqlcmdCommand(
        cmd.query,
        auth.user,
        auth.password,
        db.serviceType,
        db.serviceName,
        cmd.flags ?? []
      );
      return await executeRemoteCommand(credentials, command, timeout);
    },
  };
}

// How restoreWithSafetyDump reaches this database service: the dump with the
// backup pipeline (as the binding's role on a shared binding), the backup
// folder as the database's OS user, like the backup list and delete.
function dumpContext(
  db: DbService,
  dbName: string,
  credentials: SshTarget,
  runId: string,
  run: {
    restoredBy: string | null;
    lock: LocationLock;
    restoreInPlace: () => Promise<void>;
  }
): DumpContext {
  // The dump is recorded with its folder, so it must be one Menara can name
  // and remove files from.
  const folder = deletableBackupFolder(db.dbBackupPath);
  if (!folder) {
    throw new CodedRunFailure(
      "unsafeBackupFolder",
      {},
      `The backup folder ${db.dbBackupPath} is not a safe folder (absolute, not the root, without ..); set one to restore with a safety dump`
    );
  }
  const inFolder = (inner: string) =>
    buildDbShellCommand(db.serviceType, db.serviceName, inner, {
      runAsUser: dbOsUser(db.dbType),
      server: credentials,
    });
  /** Only folders that pass deletableBackupFolder, as a recorded one must. */
  const safeFolder = (path: string): string => {
    const safe = deletableBackupFolder(path);
    if (!safe) {
      throw new Error(`${path} is not a folder Menara removes files from`);
    }
    return safe;
  };
  return {
    runId,
    loc: dbLocationOf(db),
    restoredBy: run.restoredBy,
    folder,
    assertLockHeld: run.lock.assertHeld,
    log: runLog(runId),
    step: (label, fn) => tracked(runId, label, fn),
    restoreInPlace: run.restoreInPlace,
    copyRunSucceeded: previousCopyRunSucceeded,
    databaseExists: async () => {
      // The binding's database is provisioned with it and never dropped by
      // a restore.
      if (db.dbType !== "mysql") return true;
      const auth = dbAuth(db, "restores");
      const out = await executeRemoteCommand(
        credentials,
        buildMysqlCommand(
          mysqlDatabaseExistsQuery(dbName),
          auth.user,
          auth.password,
          db.serviceType,
          db.serviceName,
          ["-N", "-B"]
        ),
        SWAP_READ_TIMEOUT_MS
      );
      const count = out
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => /^\d+$/.test(l))
        .at(-1);
      if (count === undefined) {
        throw new Error(`Could not read whether ${dbName} exists`);
      }
      return count !== "0";
    },
    dump: async (file) => {
      await executeRemoteCommand(
        credentials,
        inFolder(`mkdir -p ${shq(folder)}`)
      );
      await executeRemoteCommand(
        credentials,
        dumpCommand(db, dbName, `${folder}/${file}`, true, credentials),
        DATA_COMMAND_TIMEOUT_MS
      );
    },
    fileBytes: (file) => backupFileBytes(credentials, db, `${folder}/${file}`),
    fileExists: async (dir, file) => {
      const out = await executeRemoteCommand(
        credentials,
        inFolder(
          `if [ -e ${shq(`${safeFolder(dir)}/${file}`)} ]; then echo present; else echo absent; fi`
        ),
        SWAP_READ_TIMEOUT_MS
      );
      if (/\bpresent\b/.test(out)) return true;
      if (/\babsent\b/.test(out)) return false;
      throw new Error(`Could not check whether ${file} exists`);
    },
    removeFiles: async (dir, files) => {
      const out = await executeRemoteCommand(
        credentials,
        inFolder(deleteBackupsCommand(safeFolder(dir), files)),
        SWAP_READ_TIMEOUT_MS
      );
      const left = new Set(
        parseBackupListing(out, dbBackupExtensionPattern(db.dbType)).map(
          (f) => f.name
        )
      );
      const still = files.filter((f) => left.has(f));
      if (still.length > 0) {
        throw new Error(`${still.join(", ")} is still in ${dir}`);
      }
    },
  };
}

// An Undo of a safety dump restores exactly the file the bookkeeping records
// for this database, from the folder recorded for it; a file that is gone
// loses its record and the run stops before anything changes.
async function requireRecordedSafetyDump(
  ctx: DumpContext,
  dbName: string,
  filename: string,
  folder: string
): Promise<void> {
  const copy = await getPreviousCopy(ctx.loc, dbName);
  // This very run recorded the copy: the Undo ran before (redelivered after
  // the worker stopped) and the record names its own dump now.
  if (copy && copy.runId === ctx.runId) {
    throw restoreNeedsReview(dbName, [copy.copyName], "rerun");
  }
  const source = copy ? previousCopySource(copy) : null;
  if (
    !source ||
    source.filename !== filename ||
    deletableBackupFolder(source.folder) !== folder
  ) {
    throw previousCopyNotFound(dbName);
  }
  if (!(await ctx.fileExists(folder, filename))) {
    await deletePreviousCopy(ctx.loc, dbName).catch(() => {});
    throw previousCopyStale(dbName, filename);
  }
}

// The size of the swap copy the bookkeeping recorded for this database, for
// a diskFull refusal ("delete the previous copy to make room"); null when
// there is none or it cannot be read.
async function previousCopyBytes(
  db: DbService,
  dbName: string,
  mechanism: "swap" | "dump"
): Promise<number | null> {
  try {
    const copy = await getPreviousCopy(dbLocationOf(db), dbName);
    return copy?.mechanism === mechanism && typeof copy.sizeBytes === "number"
      ? copy.sizeBytes
      : null;
  } catch {
    return null;
  }
}

// MySQL and shared PostgreSQL bindings restore in place after a safety dump
// (lib/jobs/restore-dump); the others load next to D and swap.
function restoresWithSafetyDump(db: DbService): boolean {
  return (
    db.dbType === "mysql" ||
    (db.dbType === "postgres" && db.dbKind === "shared")
  );
}

// The data directory needs max(2 GiB, 3 × a .gz file or 1.2 × a .sql/.bak
// file): the live database and its previous copy stay until the swap, so
// nothing is subtracted. The target backup folder needs room for the safety
// dump of a MySQL or shared PostgreSQL database (as for a backup of it) plus,
// for a cross-environment transfer, file + 1 GiB. The file is measured where
// it is now (the source server for a transfer). A refusal on the place the
// previous copy lives in names its size when there is one.
async function checkRestoreSpace(
  runId: string,
  credentials: SshTarget,
  db: DbService,
  dbName: string,
  filename: string,
  backupPath: string,
  transferFrom: EnvironmentWithServers | null
): Promise<void> {
  const log = runLog(runId);
  if (db.serviceType === "kubernetes") {
    await log("⚠ Free space not checked: Kubernetes services are skipped");
    return;
  }
  let fileBytes: number | null;
  if (transferFrom) {
    const sourceDb = dbConfig(transferFrom);
    fileBytes = await backupFileBytes(
      { ...sshTarget(sourceDb.server), run: runId },
      sourceDb,
      `${sourceDb.dbBackupPath}/${filename}`
    );
  } else {
    fileBytes = await backupFileBytes(
      credentials,
      db,
      `${backupPath}/${filename}`
    );
  }
  if (fileBytes === null) {
    await log(
      `⚠ Could not read the size of ${filename}; checking the minimums only`
    );
  }
  const inside = dbShellContext(db);
  const checks: FreeSpaceCheck[] = [];
  const dataDir = await dataDirectory(credentials, db);
  if (dataDir) {
    checks.push({
      path: dataDir,
      neededBytes: restoreNeededBytes(filename, fileBytes),
      inside,
    });
  } else {
    await log(
      "⚠ Free space not checked for the data directory: its location could not be read"
    );
  }
  // The backup folder takes the safety dump (as much room as a backup of
  // D) and, for a transfer, the staged file.
  const safetyDump = restoresWithSafetyDump(db);
  let folderBytes = 0;
  if (safetyDump) {
    const estimate = await estimateDumpBytes(credentials, db, dbName, true);
    if (estimate === null) {
      await log(
        `⚠ Could not read the size of ${dbName}; assuming the 1 GiB minimum for its safety dump`
      );
    }
    folderBytes += backupNeededBytes(estimate);
  }
  if (transferFrom) folderBytes += transferNeededBytes(fileBytes);
  if (folderBytes > 0) {
    checks.push({ path: db.dbBackupPath, neededBytes: folderBytes, inside });
  }
  try {
    await ensureFreeSpace(
      credentials,
      checks,
      log,
      recordMeasuredDisk(credentials)
    );
  } catch (err) {
    if (err instanceof DiskFullError) {
      // Deleting the previous copy frees the place it lives in: the data
      // directory for a swap copy, the backup folder for a safety dump.
      const mechanism =
        !safetyDump && dataDir && err.params.path === dataDir
          ? "swap"
          : safetyDump && err.params.path === db.dbBackupPath
            ? "dump"
            : null;
      const bytes = mechanism
        ? await previousCopyBytes(db, dbName, mechanism)
        : null;
      if (bytes !== null) {
        throw new DiskFullError({ ...err.params, previousCopyBytes: bytes });
      }
    }
    throw err;
  }
}

async function runPostgresSharedRestore(
  data: EnvironmentWithServers,
  database: string,
  filename: string,
  source: string,
  credentials: SshTarget
): Promise<void> {
  const dbSvc = dbConfig(data);
  const inner = pgSharedRestorePipeline(
    database,
    sharedDbRole(dbSvc),
    source,
    filename.endsWith(".gz")
  );
  const cmd = buildDbShellCommand(dbSvc.serviceType, dbSvc.serviceName, inner);
  await executeRemoteCommand(credentials, cmd, DATA_COMMAND_TIMEOUT_MS);
}

async function runMysqlRecreateDatabase(
  data: EnvironmentWithServers,
  database: string,
  credentials: SshTarget
): Promise<void> {
  const dbSvc = dbConfig(data);
  const auth = dbAuth(dbSvc, "restores");
  const cmd = buildMysqlCommand(
    mysqlRecreateDatabaseQuery(database),
    auth.user,
    auth.password,
    dbSvc.serviceType,
    dbSvc.serviceName
  );
  await executeRemoteCommand(credentials, cmd, DATA_COMMAND_TIMEOUT_MS);
}

async function runMysqlRestore(
  data: EnvironmentWithServers,
  database: string,
  filename: string,
  source: string,
  credentials: SshTarget
): Promise<void> {
  const dbSvc = dbConfig(data);
  const auth = dbAuth(dbSvc, "restores");
  const inner = mysqlRestorePipeline(
    database,
    source,
    filename.endsWith(".gz"),
    auth.user,
    auth.password
  );
  // Unlike the create/drop paths this one READS the dump file, so it has to run
  // as the user owning the backup directory (see runMysqlBackup).
  const cmd = buildDbShellCommand(dbSvc.serviceType, dbSvc.serviceName, inner, {
    runAsUser: dbOsUser(dbSvc.dbType),
    server: credentials,
  });
  await executeRemoteCommand(credentials, cmd, DATA_COMMAND_TIMEOUT_MS);
}

async function handleControlService(
  data: JobMap["service/control.requested"]
): Promise<{ success: true }> {
  const { environmentId, role, action, runId } = data;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error(`Environment ${environmentId} not found`);
  const cfg = getServiceConfig(environment, role);
  const credentials = { ...sshTarget(cfg.server), run: runId };

  try {
    await tracked(
      runId,
      `${action} ${cfg.serviceName} (${cfg.serviceType})`,
      async () => {
        const cmd = buildControlCommand(
          cfg.serviceType,
          cfg.serviceName,
          action,
          credentials
        );
        const output = await executeRemoteCommand(credentials, cmd);
        const trimmed = output.trim();
        if (trimmed) {
          await appendRunOutput(runId, trimmed);
        }
      }
    );

    // Before the run completes: until then the sweep skips this environment,
    // so it never sees a deliberate stop without its marker.
    await recordServiceControl(environmentId, role, action, runId);
    await appendRunOutput(runId, `✓ ${action} ${cfg.serviceName} complete`);
    await completeRun(runId);

    return { success: true };
  } catch (err) {
    await failRunFrom(runId, err, credentials);
    throw err;
  }
}

// A stop from Menara is an intentional one, so the health monitor must not
// alarm the owner; a start or restart of that role ends it. Best effort: the
// action already succeeded, and a health write must never fail the run (it
// swallows its own errors, so the run still completes).
async function recordServiceControl(
  environmentId: string,
  role: string,
  action: "start" | "stop" | "restart",
  runId: string
): Promise<void> {
  try {
    if (action === "stop") {
      const actor = await getRunActor(runId);
      await updateEnvironmentHealth(environmentId, (stored) =>
        markStopped(stored, role, actor?.userId ?? null, new Date())
      );
    } else {
      await updateEnvironmentHealth(environmentId, (stored) =>
        clearStopped(stored, new Date(), role)
      );
    }
  } catch (error) {
    console.error(`Could not record the ${action} for health:`, error);
  }
}

// Refuses `name` when it is the previous copy the bookkeeping records for a
// database at this location: it is undone or deleted from that database.
async function requireNotPreviousCopy(
  loc: DbLocation,
  engine: DatabaseType,
  name: string
): Promise<void> {
  const norm =
    engine === "postgres" ? (s: string) => s : (s: string) => s.toLowerCase();
  const copy = (await recordedSwapCopies(loc)).find(
    (c) => norm(c.copyName) === norm(name)
  );
  if (copy) throw databaseIsPreviousCopy(name, copy.database);
}

// The databases D whose restore could own `name` (a previous, scratch,
// swapping or retiring name of D). The parsed base is D itself unless the
// name may have been shortened (cut + `_<hash>`): then every D on the
// server with isReservedFor(D, name) — none when no such D is left. None
// for an ordinary name.
async function artifactBases(
  db: DbService,
  credentials: SshTarget,
  runId: string,
  name: string
): Promise<string[]> {
  const artifact = parseRestoreArtifact(
    db.dbType === "postgres" ? name : name.toLowerCase()
  );
  if (!artifact || artifact.kind === "safetyDump") return [];
  // A base ending in `_<8 hex>` may be a cut D plus its hash (or a real D
  // of that name): look the candidates up on the server.
  if (!/_[0-9a-f]{8}$/.test(artifact.base) || db.dbType === "mysql") {
    return [artifact.base];
  }
  const norm =
    db.dbType === "postgres"
      ? (s: string) => s
      : (s: string) => s.toLowerCase();
  const reader = swapContext(db, credentials, runId, null, {
    held: () => true,
    assertHeld: () => {},
  });
  const present = await listDatabases(reader, swapEngineOf(db));
  return [...present.values()]
    .map((e) => e.name)
    .filter((d) => norm(d) !== norm(name) && isReservedFor(db.dbType, d, name))
    .sort();
}

// Held while both are: a rename changes two names.
function bothLocks(a: LocationLock, b: LocationLock): LocationLock {
  return {
    held: () => a.held() && b.held(),
    assertHeld: () => {
      a.assertHeld();
      b.assertHeld();
    },
  };
}

// The safety dump recorded for `from` follows a rename to `to`: the file is
// renamed in its recorded folder to `to`'s safety name (same stamp), so the
// next restore of `to` recognizes and replaces it, and the record follows.
// A file that is gone only loses its record. Never fails the rename itself,
// which has already happened.
async function carryDumpCopy(
  db: DbService,
  credentials: SshTarget,
  runId: string,
  loc: DbLocation,
  from: string,
  to: string
): Promise<void> {
  const log = runLog(runId);
  try {
    const copy = await getPreviousCopy(loc, from);
    if (!copy) return;
    const source = previousCopySource(copy);
    const folder = source ? deletableBackupFolder(source.folder) : null;
    const stamp = /_previous_(\d{14})\.(sql\.gz|sql|bak)$/.exec(copy.copyName);
    if (!source || !folder || !stamp?.[1] || !stamp[2]) {
      await renamePreviousCopyDatabase(loc, from, to, copy.copyName);
      await log(`The previous version ${copy.copyName} now belongs to ${to}`);
      return;
    }
    const s = stamp[1];
    const at = new Date(
      `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}Z`
    );
    const renamed = safetyDumpFilename(to, at, stamp[2]);
    const inner =
      `if [ ! -e ${shq(`${folder}/${source.filename}`)} ]; then echo missing; ` +
      `elif [ -e ${shq(`${folder}/${renamed}`)} ]; then echo taken; ` +
      `elif mv -n -- ${shq(`${folder}/${source.filename}`)} ${shq(`${folder}/${renamed}`)} && [ -e ${shq(`${folder}/${renamed}`)} ]; then echo moved; fi`;
    const out = await executeRemoteCommand(
      credentials,
      buildDbShellCommand(db.serviceType, db.serviceName, inner, {
        runAsUser: dbOsUser(db.dbType),
        server: credentials,
      }),
      SWAP_READ_TIMEOUT_MS
    );
    if (/\bmissing\b/.test(out)) {
      await deletePreviousCopy(loc, from);
      await log(
        `The previous version ${source.filename} was no longer in ${folder}; its record was removed`
      );
      return;
    }
    if (!/\bmoved\b/.test(out)) {
      // Taken or not moved: keep the file's name, the record still follows.
      await renamePreviousCopyDatabase(loc, from, to, source.filename);
      await log(
        `⚠ ${source.filename} could not be renamed to ${renamed}; it stays the previous version of ${to} under its old name`
      );
      return;
    }
    await renamePreviousCopyDatabase(loc, from, to, renamed);
    await log(`Previous version renamed to ${renamed}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await log(
      `⚠ The previous version of ${from} could not be carried over to ${to}: ${message}`
    );
  }
}

// Undo a swap restore: D ↔ D__previous, or D__previous → D when D is gone
// (lib/jobs/previous-copy). Safety dumps are undone by an ordinary restore
// of the recorded file (db/restore.requested with sourceFolder).
async function handleUndoRestore(
  data: JobMap["db/previous-copy.undo.requested"]
): Promise<{ success: true; mode: "exchange" | "restoreAs" }> {
  const { environmentId, database, runId } = data;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error(`Environment ${environmentId} not found`);
  const db = dbConfig(environment);
  const credentials = { ...sshTarget(db.server), run: runId };
  try {
    const engine = swapEngineOf(db);
    const actor = await getRunActor(runId).catch(() => null);
    const { mode } = await withWorkerLocationLock(
      dbLocationOf(db),
      engine,
      database,
      (lock) =>
        undoBySwap(
          swapContext(db, credentials, runId, actor?.userId ?? null, lock),
          { engine, d: database }
        )
    );
    await appendRunOutput(
      runId,
      mode === "exchange"
        ? `✓ Restore of ${database} undone; the replaced version is now the previous version`
        : `✓ ${database} restored from its previous version`
    );
    await completeRun(runId);
    return { success: true, mode };
  } catch (err) {
    await failRunFrom(runId, err, credentials);
    throw err;
  } finally {
    await forgetDbClientGrants(db, [database]);
  }
}

// Delete the previous copy a swap restore kept (lib/jobs/previous-copy).
async function handleDeletePreviousCopy(
  data: JobMap["db/previous-copy.delete.requested"]
): Promise<{ success: true; dropped: string[] }> {
  const { environmentId, database, runId } = data;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error(`Environment ${environmentId} not found`);
  const db = dbConfig(environment);
  const credentials = { ...sshTarget(db.server), run: runId };
  try {
    const engine = swapEngineOf(db);
    const { dropped } = await withWorkerLocationLock(
      dbLocationOf(db),
      engine,
      database,
      (lock) =>
        deleteSwapCopy(swapContext(db, credentials, runId, null, lock), {
          engine,
          d: database,
        })
    );
    await appendRunOutput(
      runId,
      `✓ Previous version of ${database} deleted${dropped.length ? ` (${dropped.join(", ")})` : ""}`
    );
    await completeRun(runId);
    return { success: true, dropped };
  } catch (err) {
    await failRunFrom(runId, err, credentials);
    throw err;
  }
}

// The engines whose previous copy is a database (dedicated PostgreSQL, SQL
// Server); the others keep a safety dump.
function swapEngineOf(db: DbService): "postgres" | "mssql" {
  if (db.dbType === "mssql") return "mssql";
  if (db.dbType === "postgres" && db.dbKind !== "shared") return "postgres";
  throw new Error(
    "This database keeps its previous version as a safety dump, not a database"
  );
}

async function handleCreateDatabase(
  data: JobMap["db/database.create.requested"]
): Promise<{ success: true; database: string }> {
  const { environmentId, database, runId } = data;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error(`Environment ${environmentId} not found`);
  const db = dbConfig(environment);
  const credentials = { ...sshTarget(db.server), run: runId };

  try {
    if (!database) throw new Error("Database name is required");

    await tracked(runId, `Creating database ${database}`, async () => {
      if (db.dbType === "mssql") {
        await runMssqlCreateDatabase(environment, database, credentials);
      } else if (db.dbType === "mysql") {
        await runMysqlCreateDatabase(environment, database, credentials);
      } else {
        await runPostgresCreateDatabase(environment, database, credentials);
      }
    });

    await appendRunOutput(runId, `✓ Database created: ${database}`);
    await completeRun(runId);

    return { success: true, database };
  } catch (err) {
    await failRunFrom(runId, err, credentials);
    throw err;
  }
}

async function runPostgresCreateDatabase(
  environment: EnvironmentWithServers,
  database: string,
  credentials: SshTarget
): Promise<void> {
  const db = dbConfig(environment);
  const inner = pgPsqlPipeline(pgCreateDatabaseQuery(database));
  const cmd = buildDbShellCommand(db.serviceType, db.serviceName, inner, {
    runAsUser: "postgres",
    server: credentials,
  });
  await executeRemoteCommand(credentials, cmd);
}

async function runMssqlCreateDatabase(
  environment: EnvironmentWithServers,
  database: string,
  credentials: SshTarget
): Promise<void> {
  const db = dbConfig(environment);
  const auth = dbAuth(db, "database creation (sqlcmd needs it)");
  const cmd = buildSqlcmdCommand(
    mssqlCreateDatabaseQuery(database),
    auth.user,
    auth.password,
    db.serviceType,
    db.serviceName
  );
  await executeRemoteCommand(credentials, cmd);
}

async function runMysqlCreateDatabase(
  environment: EnvironmentWithServers,
  database: string,
  credentials: SshTarget
): Promise<void> {
  const db = dbConfig(environment);
  const auth = dbAuth(db, "database creation");
  const cmd = buildMysqlCommand(
    mysqlCreateDatabaseQuery(database),
    auth.user,
    auth.password,
    db.serviceType,
    db.serviceName
  );
  await executeRemoteCommand(credentials, cmd);
}

async function handleDropDatabase(
  data: JobMap["db/database.drop.requested"]
): Promise<{ success: true; database: string }> {
  const { environmentId, database, runId } = data;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error(`Environment ${environmentId} not found`);
  const db = dbConfig(environment);
  const credentials = { ...sshTarget(db.server), run: runId };

  try {
    if (!database) throw new Error("Database name is required");
    // Defense in depth: the action layer already blocks dropping the environment's
    // configured database, but re-check here so a hand-crafted event can't
    // wipe the default DB out from under Menara.
    if (database === db.dbName) {
      throw new Error("Refusing to drop the environment's configured database");
    }

    // Dropping D keeps its previous copy (a rescue: the Databases page
    // offers it back as D). A previous copy itself is deleted from its
    // database, never dropped here. The location lock keeps a restore, undo
    // or delete of the same database out meanwhile.
    const loc = dbLocationOf(db);
    const drop = () =>
      withWorkerLocationLock(loc, db.dbType, database, (lock) =>
        tracked(runId, `Dropping database ${database}`, async () => {
          lock.assertHeld();
          if (db.dbType === "mssql") {
            await runMssqlDropDatabase(environment, database, credentials);
          } else if (db.dbType === "mysql") {
            await runMysqlDropDatabase(environment, database, credentials);
          } else {
            await runPostgresDropDatabase(environment, database, credentials);
          }
        })
      );
    // A name shaped like a restore's copy of D is checked under D's lock
    // (Rulings 23–24): a restore of D that is about to record it as D's
    // previous copy holds that lock, so the check cannot race it.
    const bases = await artifactBases(db, credentials, runId, database);
    const underLocks = async (rest: string[]): Promise<void> => {
      const [base, ...others] = rest;
      if (base === undefined) {
        await requireNotPreviousCopy(loc, db.dbType, database);
        await drop();
        return;
      }
      await withWorkerLocationLock(loc, db.dbType, base, () =>
        underLocks(others)
      );
    };
    await underLocks(bases);

    await revokeDbClientRightsOn(db, runId, database);
    await appendRunOutput(runId, `✓ Database dropped: ${database}`);
    await completeRun(runId);

    return { success: true, database };
  } catch (err) {
    await failRunFrom(runId, err, credentials);
    throw err;
  } finally {
    await forgetDbClientGrants(db, [database]);
  }
}

async function runPostgresDropDatabase(
  environment: EnvironmentWithServers,
  database: string,
  credentials: SshTarget
): Promise<void> {
  const db = dbConfig(environment);
  // `WITH (FORCE)` (Postgres 13+) terminates active connections so the DROP
  // doesn't fail with "database is being accessed by other users".
  const inner = pgPsqlPipeline(pgDropDatabaseQuery(database));
  const cmd = buildDbShellCommand(db.serviceType, db.serviceName, inner, {
    runAsUser: "postgres",
    server: credentials,
  });
  await executeRemoteCommand(credentials, cmd);
}

async function runMssqlDropDatabase(
  environment: EnvironmentWithServers,
  database: string,
  credentials: SshTarget
): Promise<void> {
  const db = dbConfig(environment);
  const auth = dbAuth(db, "database drop (sqlcmd needs it)");
  const cmd = buildSqlcmdCommand(
    mssqlDropDatabaseQuery(database),
    auth.user,
    auth.password,
    db.serviceType,
    db.serviceName
  );
  await executeRemoteCommand(credentials, cmd);
}

async function runMysqlDropDatabase(
  environment: EnvironmentWithServers,
  database: string,
  credentials: SshTarget
): Promise<void> {
  const db = dbConfig(environment);
  const auth = dbAuth(db, "database drop");
  const cmd = buildMysqlCommand(
    mysqlDropDatabaseQuery(database),
    auth.user,
    auth.password,
    db.serviceType,
    db.serviceName
  );
  await executeRemoteCommand(credentials, cmd);
}

async function handleRenameDatabase(
  data: JobMap["db/database.rename.requested"]
): Promise<{ success: true; from: string; to: string }> {
  const { environmentId, from, to, runId } = data;
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error(`Environment ${environmentId} not found`);
  const db = dbConfig(environment);
  const credentials = { ...sshTarget(db.server), run: runId };

  try {
    if (!from || !to) throw new Error("Source and target names are required");
    if (from === to) throw new Error("New name must differ from the old name");
    // Defense in depth: the action layer already blocks renaming the environment's
    // configured database, but re-check here so a hand-crafted event can't
    // orphan the default DB out from under Menara.
    if (from === db.dbName) {
      throw new Error(
        "Refusing to rename the environment's configured database"
      );
    }

    // MySQL/MariaDB have no RENAME DATABASE, so their rename copies the schema
    // and drops the original — say so in the run log, since it takes time
    // proportional to the data instead of being instant like the other two.
    const label =
      db.dbType === "mysql"
        ? `Renaming database ${from} → ${to} (copy + drop — MySQL has no RENAME DATABASE)`
        : `Renaming database ${from} → ${to}`;
    const renameLive = () =>
      tracked(runId, label, async () => {
        if (db.dbType === "mssql") {
          await runMssqlRenameDatabase(environment, from, to, credentials);
        } else if (db.dbType === "mysql") {
          await runMysqlRenameDatabase(environment, from, to, credentials);
        } else {
          await runPostgresRenameDatabase(environment, from, to, credentials);
        }
      });
    // The previous copy of `from` follows it (lib/jobs/previous-copy), under
    // the location locks of both names.
    const loc = dbLocationOf(db);
    await requireNotPreviousCopy(loc, db.dbType, from);
    const engine = db.dbType;
    // A rename that changes only the case on an engine that folds it
    // (Sales → sales) names one lock key: take it once, not twice.
    const sameKey =
      databaseLocationLockKey(loc, engine, from) ===
      databaseLocationLockKey(loc, engine, to);
    const underBothLocks = (
      fn: (lock: LocationLock) => Promise<void>
    ): Promise<void> =>
      withWorkerLocationLock(loc, engine, from, (fromLock) =>
        sameKey
          ? fn(fromLock)
          : withWorkerLocationLock(loc, engine, to, (toLock) =>
              fn(bothLocks(fromLock, toLock))
            )
      );
    await underBothLocks(async (lock) => {
      if (engine === "mysql" || db.dbKind === "shared") {
        if (await getPreviousCopy(loc, to)) throw previousCopyExists(to);
        lock.assertHeld();
        await renameLive();
        await carryDumpCopy(db, credentials, runId, loc, from, to);
        return;
      }
      const { carried } = await renameWithSwapCopy(
        swapContext(db, credentials, runId, null, lock),
        { engine, from, to, renameLive }
      );
      if (carried) {
        await appendRunOutput(runId, `Previous version renamed to ${carried}`);
      }
    });

    await revokeDbClientRightsOn(db, runId, from);
    await appendRunOutput(runId, `✓ Database renamed: ${from} → ${to}`);
    await completeRun(runId);

    return { success: true, from, to };
  } catch (err) {
    await failRunFrom(runId, err, credentials);
    throw err;
  } finally {
    await forgetDbClientGrants(db, [from, to]);
  }
}

async function runPostgresRenameDatabase(
  environment: EnvironmentWithServers,
  from: string,
  to: string,
  credentials: SshTarget
): Promise<void> {
  const db = dbConfig(environment);
  const inner = pgPsqlPipeline(pgRenameDatabaseQuery(from, to));
  const cmd = buildDbShellCommand(db.serviceType, db.serviceName, inner, {
    runAsUser: "postgres",
    server: credentials,
  });
  await executeRemoteCommand(credentials, cmd);
}

async function runMssqlRenameDatabase(
  environment: EnvironmentWithServers,
  from: string,
  to: string,
  credentials: SshTarget
): Promise<void> {
  const db = dbConfig(environment);
  const auth = dbAuth(db, "database rename (sqlcmd needs it)");
  const cmd = buildSqlcmdCommand(
    mssqlRenameDatabaseQuery(from, to),
    auth.user,
    auth.password,
    db.serviceType,
    db.serviceName
  );
  await executeRemoteCommand(credentials, cmd);
}

async function runMysqlRenameDatabase(
  environment: EnvironmentWithServers,
  from: string,
  to: string,
  credentials: SshTarget
): Promise<void> {
  const db = dbConfig(environment);
  const auth = dbAuth(db, "database rename");
  // A pipeline rather than a query — the copy spans three client invocations.
  // Nothing touches the filesystem, so no `runAsUser` is needed.
  const inner = mysqlRenameDatabasePipeline(from, to, auth.user, auth.password);
  const cmd = buildDbShellCommand(db.serviceType, db.serviceName, inner);
  await executeRemoteCommand(credentials, cmd);
}

// Job names and payload keys were renamed when "project" became "environment"
// (`project/mock-time.*` -> `environment/mock-time.*`, `projectId` ->
// `environmentId`). Jobs already sitting in Redis when the worker rolls out
// still carry the old shape, so both are mapped forward here; the aliases can
// go once no pre-rename job can be queued anymore.
const LEGACY_JOB_NAMES: Record<string, JobName> = {
  "project/mock-time.legacy": "environment/mock-time.legacy",
  "project/mock-time.reset-legacy": "environment/mock-time.reset-legacy",
};

function normalizeJobName(name: string): JobName {
  return LEGACY_JOB_NAMES[name] ?? (name as JobName);
}

/**
 * One instance backup. runInstanceBackup holds a Postgres advisory lock for
 * the whole run, so a manual run, the schedule and an update's backup (in
 * another container) never overlap: the loser records nothing and is
 * skipped. The outcome is recorded in instance_backups, so a failed backup
 * is a completed job.
 */
export async function handleInstanceBackup(
  trigger: "schedule" | "manual"
): Promise<unknown> {
  const result = await runInstanceBackup(trigger);
  if (result.status === "alreadyRunning") {
    console.warn(
      `Instance backup (${trigger}) skipped: one is already running`
    );
  }
  return result;
}

// A database job that changes or drops a database or its previous copy runs
// its work at most once (lib/db-restore/runs): a re-run of a restore whose
// swap already happened would retire the copy it just made. BullMQ sets
// maxStalledCount per worker only, so its per-job equivalent is here: a job
// moved back from a stall is refused, and so is any delivery that cannot
// claim the run (it already logged something, or is closed). A run still
// marked started is failed for someone to check; a closed one is left alone.
async function claimDatabaseRun(
  job: Job,
  runId: string,
  database: string
): Promise<void> {
  const stalled = (job.stalledCounter ?? 0) > 0;
  if (!stalled && (await claimRun(runId, DATABASE_RUN_CLAIM))) return;
  const refusal = restoreNeedsReview(database, [], "rerun");
  await appendRunOutput(runId, `✗ ${refusal.message}`).catch(() => {});
  await failRun(
    runId,
    { message: refusal.message, code: refusal.code, params: refusal.params },
    { onlyIfStarted: true }
  ).catch(() => false);
  throw refusal;
}

/**
 * After a sweep: start the changelog backfill when the project never finished
 * one. Never fails the sweep; the next sweep asks again.
 */
async function startChangelogBackfill(projectId: string): Promise<void> {
  try {
    if (await shouldStartChangelogBackfill(projectId)) {
      await enqueueChangelogBackfill(projectId);
    }
  } catch (error) {
    console.error(
      `Could not start the Jira changelog backfill for ${projectId}:`,
      error
    );
  }
}

/**
 * After a sync: queue the copy of files that have none yet. Never fails the
 * sync; the next one asks again.
 */
async function startAttachmentCopy(projectId: string): Promise<void> {
  try {
    if (await shouldStartAttachmentCopy(projectId)) {
      await enqueueAttachmentCopy(projectId);
    }
  } catch (error) {
    console.error(
      `Could not start the Jira attachment copy for ${projectId}:`,
      error
    );
  }
}

// Dispatches a job to its handler by name. The Worker calls this for every job;
// a thrown error propagates to BullMQ, which (with attempts: 1) marks the job
// failed — the handlers have already recorded the run failure in Postgres.
//
// Every branch parses `job.data` against the payload contract in
// lib/jobs/payloads before the handler sees it: BullMQ data is untyped JSON out
// of Redis, and these handlers build shell pipelines and SQL DDL from it.
export async function processJob(job: Job): Promise<unknown> {
  const name = normalizeJobName(job.name);
  const raw = migrateLegacyPayload(name, job.data);
  switch (name) {
    case "db/backup.requested":
      return handleCreateDatabaseBackup(parseJobPayload(name, raw));
    case "db/restore.requested": {
      const data = parseJobPayload(name, raw);
      await claimDatabaseRun(job, data.runId, data.database ?? "");
      return handleRestoreDatabaseBackup(data);
    }
    case "db/previous-copy.undo.requested": {
      const data = parseJobPayload(name, raw);
      await claimDatabaseRun(job, data.runId, data.database);
      return handleUndoRestore(data);
    }
    case "db/previous-copy.delete.requested": {
      const data = parseJobPayload(name, raw);
      await claimDatabaseRun(job, data.runId, data.database);
      return handleDeletePreviousCopy(data);
    }
    case "db/database.create.requested":
      return handleCreateDatabase(parseJobPayload(name, raw));
    case "db/database.drop.requested": {
      const data = parseJobPayload(name, raw);
      await claimDatabaseRun(job, data.runId, data.database);
      return handleDropDatabase(data);
    }
    case "db/database.rename.requested": {
      const data = parseJobPayload(name, raw);
      await claimDatabaseRun(job, data.runId, data.from);
      return handleRenameDatabase(data);
    }
    case "service/control.requested":
      return handleControlService(parseJobPayload(name, raw));
    case "environment/mock-time.legacy":
      return handleMockEnvironmentTimeLegacy(parseJobPayload(name, raw));
    case "environment/mock-time.reset-legacy":
      return handleMockEnvironmentTimeResetLegacy(parseJobPayload(name, raw));
    case "jira/sync.project": {
      const data = parseJobPayload(name, raw);
      const outcome = await pullProject(data.projectId, { full: data.full });
      await startChangelogBackfill(data.projectId);
      await startAttachmentCopy(data.projectId);
      return outcome;
    }
    case "jira/issue.changed": {
      const data = parseJobPayload(name, raw);
      const { result, projectId } = await syncIssueById(
        data.connectionId,
        data.jiraIssueId
      );
      if (result === "applied" && projectId) {
        await startAttachmentCopy(projectId);
      }
      return result;
    }
    case "jira/push.issue": {
      const data = parseJobPayload(name, raw);
      return pushIssue(data.issueId, data.fields, data.actorId);
    }
    case "jira/push.comment":
      // A transient failure throws while BullMQ has tries left (the comment
      // stays pending); the last try records the failure on the comment.
      return pushComment(parseJobPayload(name, raw).commentId, undefined, {
        final: job.attemptsMade + 1 >= (job.opts?.attempts ?? 1),
      });
    case "jira/changelog.backfill":
      return backfillChangelog(parseJobPayload(name, raw).projectId);
    case "jira/attachments.copy":
      return copyAttachments(parseJobPayload(name, raw).projectId);
    case "deploy/run.requested":
      return handleDeploy(parseJobPayload(name, raw));
    case "release/prepare.requested":
      return handlePrepareRelease(parseJobPayload(name, raw));
    case "provision/run.requested":
      return runProvisioning(parseJobPayload(name, raw));
    case "environment/teardown.requested":
      return runTeardown(parseJobPayload(name, raw));
    case "environment/archives.prune":
      parseJobPayload(name, raw);
      return pruneEnvironmentArchives();
    case "deploy/lock-sweep":
      parseJobPayload(name, raw);
      try {
        return await sweepExpiredLocks();
      } finally {
        // It shares the job for its clock only, and must not keep its slot
        // from a deploy.
        void postMissedDeployResults(new Date());
      }
    case "disk.check":
      parseJobPayload(name, raw);
      return runDiskCheck();
    case "health.check":
      parseJobPayload(name, raw);
      return runHealthCheck();
    case "proxmox.sync":
      parseJobPayload(name, raw);
      return runProxmoxSync();
    case "assistant/uploads.prune":
      parseJobPayload(name, raw);
      return pruneUnsentUploads();
    case "chat/files.sweep":
      parseJobPayload(name, raw);
      await sweepChatFiles();
      return sweepChatNotices();
    case "issues/comment-drafts.prune":
      parseJobPayload(name, raw);
      return deleteStaleDrafts(new Date());
    case "issues/comment-push.sweep":
      parseJobPayload(name, raw);
      return failStuckCommentPushes(new Date());
    case "assistant/temporary.prune":
      parseJobPayload(name, raw);
      return pruneTemporaryConversations();
    case "approvals/expire":
      parseJobPayload(name, raw);
      return expireStaleApprovals();
    // Delivered on their own queue (lib/notifications/worker), never here.
    case "notifications/push":
    case "notifications/push.summary":
    case "chat/push":
      throw new Error(`Job "${name}" belongs on the notifications queue`);
    case "instance/backup.run":
      return handleInstanceBackup(parseJobPayload(name, raw).trigger);
    case "instance/update.check":
      parseJobPayload(name, raw);
      return runInstanceUpdateCheck();
    // A key job records its outcome in ssh_key_jobs, so it never throws for a
    // server that failed.
    case "server-key-move-all":
      return runKeyJob("moveAll", parseJobPayload(name, raw).keyJobId);
    case "server-key-rotate":
      return runKeyJob("rotate", parseJobPayload(name, raw).keyJobId);
    default: {
      // Exhaustiveness guard: a new JobName without a case is a compile error.
      const _exhaustive: never = name;
      throw new Error(`Unknown job name: ${String(_exhaustive)}`);
    }
  }
}
