// `menara backup run [--trigger schedule|manual|update|restore] [--keep-local]`: one instance
// backup to the configured S3 connection, or local when none is chosen.
// Prints the result as one JSON line; exits non-zero when it failed.
import type { BackupTrigger } from "@/lib/instance-backup/archive";

export const BACKUP_USAGE = `Usage: menara backup run [--trigger schedule|manual|update|restore] [--keep-local]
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
recorded at all.`;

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

export async function runBackup(args: string[]): Promise<number> {
  if (args.includes("--help")) {
    console.log(BACKUP_USAGE);
    return 0;
  }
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
