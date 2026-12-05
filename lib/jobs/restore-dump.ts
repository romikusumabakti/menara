import type { DbLocation } from "@/lib/db-restore/copies";
import { setPreviousCopy } from "@/lib/db-restore/copies";
import {
  parseRestoreArtifact,
  safetyDumpFilename,
} from "@/lib/db-restore/names";

// The safety-dump mechanism of a database restore (MySQL/MariaDB, which
// cannot rename a database, and shared PostgreSQL bindings, whose role cannot
// create one). Before the existing in-place restore, D is dumped into the
// environment's backup folder as `D_previous_<stamp>.sql.gz` with the backup
// pipeline; a failed dump stops the run before D is touched. The dump is then
// recorded as D's previous copy — also when the in-place restore fails, as
// it is the only copy of D as it was — and the safety file it replaces is
// removed.
//
// It only ever removes its own dump (before it is recorded) and the file the
// replaced bookkeeping row names — never a file found by its name alone. The
// caller holds the location lock (withDatabaseLocationLock) around it.

/** The extension of a safety dump: compressed, as backups are by default. */
const SAFETY_EXT = "sql.gz";

export type DumpContext = {
  runId: string;
  /** Where the database lives, the bookkeeping key. */
  loc: DbLocation;
  /** The user who asked for the restore, for the bookkeeping. */
  restoredBy: string | null;
  log: (line: string) => Promise<void>;
  /** Logs `label`, runs `fn`, logs the failure and rethrows. */
  step: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  now?: () => Date;
  /**
   * Throws restoreLocationLockLost when the location lock's session is gone;
   * called right before every destructive step.
   */
  assertLockHeld: () => void;
  /** Whether D exists (a shared binding's database always does). */
  databaseExists: () => Promise<boolean>;
  /**
   * Dumps D into the backup folder as `file` with the backup pipeline, which
   * writes `<file>.partial` and moves it into place when complete.
   */
  dump: (file: string) => Promise<void>;
  /** The existing in-place restore, with its own steps. */
  restoreInPlace: () => Promise<void>;
  /** Size of a file in the backup folder in bytes, or null. */
  fileBytes: (file: string) => Promise<number | null>;
  /** Removes exactly these files from the backup folder; throws on failure. */
  removeFiles: (files: string[]) => Promise<void>;
};

export type DumpRestore = {
  /** The database being restored. */
  d: string;
  /** The backup file restored from (bookkeeping). */
  filename: string;
};

const message = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

function isLockLost(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "restoreLocationLockLost"
  );
}

function lockStillHeld(ctx: DumpContext): boolean {
  try {
    ctx.assertLockHeld();
    return true;
  } catch (err) {
    if (isLockLost(err)) return false;
    throw err;
  }
}

/** Removes this run's own files; a failure is logged, never thrown. */
async function removeOwn(ctx: DumpContext, files: string[]): Promise<void> {
  try {
    await ctx.removeFiles(files);
  } catch (err) {
    await ctx.log(`⚠ ${files[0]} could not be removed: ${message(err)}`);
  }
}

/**
 * Restore D in place after saving it as a safety dump. Returns the safety
 * file (null when D did not exist, so there was nothing to save) and the
 * older safety file this restore replaced (null when there was none, or it
 * is not one this run may remove).
 */
export async function restoreWithSafetyDump(
  ctx: DumpContext,
  r: DumpRestore
): Promise<{ safetyFile: string | null; replacedCopy: string | null }> {
  const { d } = r;
  const file = safetyDumpFilename(d, ctx.now?.() ?? new Date(), SAFETY_EXT);

  if (!(await ctx.databaseExists())) {
    // Nothing to keep: restore into a fresh D. A copy recorded for an
    // earlier D (dropped, kept as a rescue) stays recorded.
    await ctx.log(`${d} does not exist; there is no current version to save`);
    ctx.assertLockHeld();
    await ctx.restoreInPlace();
    return { safetyFile: null, replacedCopy: null };
  }

  await ctx.step(`Saving the current database as ${file}`, async () => {
    try {
      await ctx.dump(file);
    } catch (err) {
      // The pipeline removes its partial file itself; this also covers a
      // run cut off before that. The name carries this run's stamp.
      await removeOwn(ctx, [file, `${file}.partial`]);
      throw err;
    }
  });

  try {
    ctx.assertLockHeld();
  } catch (err) {
    // Nothing was restored: the dump is this run's own and unrecorded.
    if (isLockLost(err)) await removeOwn(ctx, [file]);
    throw err;
  }

  let restoreError: unknown = null;
  try {
    await ctx.restoreInPlace();
  } catch (err) {
    // A failed in-place restore may have dropped D already: the dump is the
    // only copy of D as it was, so it is recorded all the same.
    restoreError = err;
  }

  const sizeBytes = await ctx.fileBytes(file).catch(() => null);
  const input = {
    mechanism: "dump" as const,
    copyName: file,
    sizeBytes,
    sourceBackup: r.filename,
    runId: ctx.runId,
    restoredBy: ctx.restoredBy,
  };
  let bookkept = false;
  let replaced: Awaited<ReturnType<typeof setPreviousCopy>> = null;
  for (let attempt = 1; attempt <= 2 && !bookkept; attempt++) {
    try {
      replaced = await setPreviousCopy(ctx.loc, d, input);
      bookkept = true;
    } catch (err) {
      await ctx.log(
        `⚠ The previous copy ${file} could not be recorded (attempt ${attempt} of 2): ${message(err)}`
      );
    }
  }
  if (!bookkept) {
    // The older copy stays recorded and in place; the new file stays in the
    // backup folder as an ordinary backup.
    await ctx.log(
      `⚠ ${file} is not recorded as the previous version of ${d}; it stays in the backup list, where it can be restored like a backup. Undo still restores the older previous version.`
    );
    if (restoreError) throw restoreError;
    return { safetyFile: file, replacedCopy: null };
  }

  const old = await removeReplaced(ctx, d, file, replaced);
  if (restoreError) {
    await ctx.log(
      `The previous version was saved as ${file} and can be restored with Undo`
    );
    throw restoreError;
  }
  return { safetyFile: file, replacedCopy: old };
}

/**
 * Remove the safety file the bookkeeping row `replaced` named, once the new
 * one is recorded. Returns its name, or null when there is none to remove.
 */
async function removeReplaced(
  ctx: DumpContext,
  d: string,
  file: string,
  replaced: Awaited<ReturnType<typeof setPreviousCopy>>
): Promise<string | null> {
  if (!replaced) return null;
  const old = replaced.copyName;
  // The same name: a restore in the same second wrote over it.
  if (old === file) return null;
  if (
    replaced.mechanism !== "dump" ||
    parseRestoreArtifact(old)?.kind !== "safetyDump"
  ) {
    await ctx.log(
      `⚠ The previous copy recorded for ${d} was ${old}, which is not a safety dump; left in place`
    );
    return null;
  }
  if (!lockStillHeld(ctx)) {
    // The run has succeeded; without the lock another run may be at work.
    // The file is no longer recorded, so it shows in the backup list.
    await ctx.log(
      `⚠ The lock was lost; the older previous copy ${old} was left in place and now shows in the backup list`
    );
    return old;
  }
  await ctx.step("Removing older previous copy", async () => {
    try {
      await ctx.removeFiles([old]);
    } catch (err) {
      // The restore itself is done and the record points to the new file;
      // the old one only costs disk until removed.
      await ctx.log(
        `⚠ The older previous copy ${old} could not be removed: ${message(err)}`
      );
    }
  });
  return old;
}
