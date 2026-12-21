// `menara backup run [--trigger schedule|manual|update|restore] [--keep-local]`: one instance
// backup to the configured S3 connection, or local when none is chosen.
// `menara backup fetch <objectKey>`: a copy of an S3 backup in the local
// backups dir. Each prints its result as one JSON line; exits non-zero when it
// failed.
import type { BackupTrigger } from "@/lib/instance-backup/archive";
import { BACKUP_OBJECT_KEY_RE } from "@/lib/updates/request";

export const BACKUP_USAGE = `Usage: menara backup run [--trigger schedule|manual|update|restore] [--keep-local]
       menara backup fetch <objectKey>
  (in the image: bun dist/cli.js backup run [--trigger …] [--keep-local])

Dumps DATABASE_URL, mirrors the Garage bucket and uploads both with a
manifest to the backup destination chosen in Admin → Backups, or keeps them in
/var/lib/menara/backups when none is chosen. Release files (Garage keys under
releases/) are not copied: they stay in Garage only. The trigger defaults to manual.
Prints one JSON line {id,status,location,objectKey,localObjectKey,errorCode};
exit 1 on failure. A restore-trigger backup, or any backup run with
--keep-local, keeps a local copy too (localObjectKey, restorable as
local:<localObjectKey>): the host updater undoes a failed restore or a failed
stateful upgrade from it.
While another backup runs, nothing is done: status "alreadyRunning", errorCode
"backupAlreadyRunning", exit 1. id is null then, and when the run could not be
recorded at all.

fetch copies the S3 backup <objectKey> (menara-backups/<instance>/<name>/ on
the destination chosen in Admin → Backups) into /var/lib/menara/backups,
checked against its manifest. Prints one JSON line
{status,localObjectKey,errorCode}: status "fetched" with the copy restorable
as local:<localObjectKey>, exit 0; status "failed" with a restore error code,
exit 1. The host updater runs it before a restore that moves Postgres to a
newer major.`;

const TRIGGERS: readonly BackupTrigger[] = [
  "schedule",
  "manual",
  "update",
  "restore",
];

export type BackupArgs = { trigger: BackupTrigger; keepLocal: boolean };

/**
 * The options from `run [--trigger <t>] [--keep-local]` (any order, each at
 * most once), or null for invalid arguments.
 */
export function parseBackupArgs(args: string[]): BackupArgs | null {
  const [sub, ...rest] = args;
  if (sub !== "run") return null;
  let trigger: BackupTrigger | null = null;
  let keepLocal = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--keep-local" && !keepLocal) {
      keepLocal = true;
    } else if (rest[i] === "--trigger" && trigger === null) {
      const value = rest[++i];
      trigger = TRIGGERS.find((t) => t === value) ?? null;
      if (trigger === null) return null;
    } else {
      return null;
    }
  }
  return { trigger: trigger ?? "manual", keepLocal };
}

/** The S3 key from `fetch <objectKey>`, or null for anything else. */
export function parseFetchArgs(args: string[]): string | null {
  const [sub, key, ...rest] = args;
  if (sub !== "fetch" || key === undefined || rest.length > 0) return null;
  if (key.startsWith("local:")) return null;
  return BACKUP_OBJECT_KEY_RE.test(key) ? key : null;
}

async function runFetch(args: string[]): Promise<number> {
  const key = parseFetchArgs(args);
  if (key === null) {
    console.error(BACKUP_USAGE);
    console.log(
      JSON.stringify({
        status: "failed",
        localObjectKey: null,
        errorCode: "restoreNotFound",
      })
    );
    return 1;
  }
  // Loaded here so `--help` needs neither a database nor SECRETS_KEY.
  const [restore, archive, { pgClient }] = await Promise.all([
    import("@/lib/instance-backup/restore"),
    import("@/lib/instance-backup/archive"),
    import("@/lib/db"),
  ]);
  const result = await restore.fetchBackup(key, {
    async openSource(objectKey) {
      try {
        return await restore.openBackupSource(objectKey);
      } finally {
        // Only the destination is read from the database.
        await pgClient()
          .end({ timeout: 5 })
          .catch(() => {});
      }
    },
    localRoot: archive.LOCAL_BACKUP_ROOT,
    instance: archive.instanceName(),
    log: (line) => console.error(line),
  });
  console.log(JSON.stringify(result));
  return result.status === "fetched" ? 0 : 1;
}

export async function runBackup(args: string[]): Promise<number> {
  if (args.includes("--help")) {
    console.log(BACKUP_USAGE);
    return 0;
  }
  if (args[0] === "fetch") return runFetch(args);
  const parsed = parseBackupArgs(args);
  if (!parsed) {
    console.error(BACKUP_USAGE);
    return 1;
  }
  // Loaded here so `--help` needs neither a database nor SECRETS_KEY.
  const { BackupRecordError, runInstanceBackup } = await import(
    "@/lib/instance-backup/archive"
  );
  try {
    const result = await runInstanceBackup(
      parsed.trigger,
      {},
      {
        keepLocal: parsed.keepLocal,
      }
    );
    console.log(JSON.stringify(result));
    return result.status === "succeeded" ? 0 : 1;
  } catch (error) {
    // The run could not even be recorded (e.g. the database is down).
    // runInstanceBackup only throws BackupRecordError, which carries the
    // location the run would have used (destination configured or failing →
    // "s3", none → "local"). Anything else failed before the destination was
    // read (setting up the run itself), so no destination is known and the
    // location is the one a run without a destination uses: "local".
    console.error(
      error instanceof BackupRecordError
        ? error.message
        : `backupFailed: ${(error as Error)?.name ?? "Error"}`
    );
    console.log(
      JSON.stringify({
        id: null,
        status: "failed",
        location: error instanceof BackupRecordError ? error.location : "local",
        objectKey: null,
        localObjectKey: null,
        errorCode: "backupFailed",
      })
    );
    return 1;
  }
}
