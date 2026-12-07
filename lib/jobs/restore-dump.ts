import { deletableBackupFolder } from "@/lib/backup-listing";
import type { DbLocation } from "@/lib/db-restore/copies";
import { getPreviousCopy, setPreviousCopy } from "@/lib/db-restore/copies";
import {
  restoreNeedsReview,
  restoreSafetyNameTaken,
  restoreTargetExists,
} from "@/lib/db-restore/errors";
import {
  parseRestoreArtifact,
  type RestoreEngine,
  safetyDumpFilename,
} from "@/lib/db-restore/names";

// The safety-dump mechanism of a database restore (MySQL/MariaDB, which
// cannot rename a database, and shared PostgreSQL bindings, whose role cannot
// create one). Before the existing in-place restore, D is dumped into the
// environment's backup folder as `D_previous_<stamp>.sql.gz` with the backup
// pipeline; a failed dump stops the run before D is touched. The dump is then
// recorded as D's previous copy, with its folder, before the in-place restore
// starts — a restore that fails or never finishes leaves it recorded, as it
// is the only copy of D as it was — and the safety file it replaces is
// removed from the folder recorded for it only after the restore succeeded.
//
// It only ever removes its own files (the dump's `.partial`, or the dump
// itself before it is recorded) and the file the replaced bookkeeping row
// names — never a file found by its name alone, and never a file that was
// there before this run (the dump refuses a name already taken). The caller
// holds the location lock (withDatabaseLocationLock) around it.

/** The extension of a safety dump: compressed, as backups are by default. */
const SAFETY_EXT = "sql.gz";

export type DumpContext = {
  runId: string;
  /** Where the database lives, the bookkeeping key. */
  loc: DbLocation;
  /** The user who asked for the restore, for the bookkeeping. */
  restoredBy: string | null;
  /**
   * The environment's backup folder, absolute and without trailing slashes
   * (deletableBackupFolder), where the dump is written and recorded.
   */
  folder: string;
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
   * Whether the run that recorded the current copy succeeded (false for a
   * failed, interrupted or missing run).
   */
  copyRunSucceeded: (runId: string | null) => Promise<boolean>;
  /**
   * Dumps D into `folder` as `file` with the backup pipeline, which writes
   * `<file>.partial` and moves it into place only when complete.
   */
  dump: (file: string) => Promise<void>;
  /** The existing in-place restore, with its own steps. */
  restoreInPlace: () => Promise<void>;
  /** Size of a file in `folder` in bytes, or null. */
  fileBytes: (file: string) => Promise<number | null>;
  /** Whether `file` exists in `folder` (an absolute folder); throws when unknown. */
  fileExists: (folder: string, file: string) => Promise<boolean>;
  /** Removes exactly these files from `folder`; throws on failure. */
  removeFiles: (folder: string, files: string[]) => Promise<void>;
};

export type DumpRestore = {
  engine: RestoreEngine;
  /** The database being restored. */
  d: string;
  /** The backup file restored from (bookkeeping, same-name check). */
  filename: string;
  /** An Undo: `filename` is the recorded copy itself (checked by the caller). */
  undo?: boolean;
  /** D must not exist (a restore into a new database): never replace it. */
  expectAbsent?: boolean;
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
    await ctx.removeFiles(ctx.folder, files);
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

  // This very run recorded the copy: it ran before (redelivered after the
  // worker stopped) and that dump may be the only copy of D as it was — a
  // second run would dump the half-restored D over it and remove it.
  const recorded = await getPreviousCopy(ctx.loc, d);
  if (recorded && recorded.runId === ctx.runId) {
    throw restoreNeedsReview(d, [recorded.copyName], "rerun");
  }

  const exists = await ctx.databaseExists();
  if (r.expectAbsent && exists) throw restoreTargetExists(d);
  if (!exists) {
    // Nothing to keep: restore into a fresh D. A copy recorded for an
    // earlier D (dropped, kept as a rescue) stays recorded.
    await ctx.log(`${d} does not exist; there is no current version to save`);
    ctx.assertLockHeld();
    await ctx.restoreInPlace();
    return { safetyFile: null, replacedCopy: null };
  }

  // The recorded copy was saved by a restore that did not succeed: D may be
  // half restored and the copy is the only version from before it. A new
  // restore would dump D over it and remove it, so only Undo (restoring
  // that very copy) or deleting the copy first may go ahead.
  if (
    !r.undo &&
    recorded?.mechanism === "dump" &&
    !(await ctx.copyRunSucceeded(recorded.runId))
  ) {
    throw restoreNeedsReview(d, [recorded.copyName], "unfinished");
  }

  // Dumping onto a taken name would overwrite that file: the previous copy
  // of a restore in the same second, or the very file an undo restores.
  if (file === r.filename || (await ctx.fileExists(ctx.folder, file))) {
    throw restoreSafetyNameTaken(file);
  }

  await ctx.step(`Saving the current database as ${file}`, async () => {
    try {
      await ctx.dump(file);
    } catch (err) {
      // A failed dump never moved anything into place: only its partial
      // file can be this run's (the pipeline usually removes it itself).
      await removeOwn(ctx, [`${file}.partial`]);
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

  // Recorded before a single row is loaded: if the worker dies mid-load,
  // the dump is already the previous copy (Undo), and the older one is
  // still on disk — it is removed only after a restore that succeeded.
  const sizeBytes = await ctx.fileBytes(file).catch(() => null);
  const input = {
    mechanism: "dump" as const,
    copyName: file,
    copyFolder: ctx.folder,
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
      `⚠ ${file} in ${ctx.folder} is not recorded as the previous version of ${d}. It holds ${d} as it was before this restore and stays in the backup list: to go back to that version, restore ${file} from the backup list by hand.`
    );
  }

  let restoreError: unknown = null;
  try {
    await ctx.restoreInPlace();
  } catch (err) {
    // A failed in-place restore may have dropped D already: the dump is the
    // only copy of D as it was, and it is recorded already.
    restoreError = err;
  }

  if (!bookkept) {
    if (restoreError) throw restoreError;
    return { safetyFile: file, replacedCopy: null };
  }

  if (restoreError) {
    // D may be anything now: the older copy is kept as well (it can be the
    // very file this restore read, e.g. an Undo), unrecorded, so it shows
    // in the backup list. Only a restore that succeeded removes it — an
    // Undo's source included, keeping one copy (Ruling 24).
    if (replaced && replaced.mechanism === "dump") {
      await ctx.log(
        `The older previous version ${replaced.copyName}${replaced.copyFolder ? ` in ${replaced.copyFolder}` : ""} was kept and now shows in the backup list`
      );
    }
    await ctx.log(
      `The previous version was saved as ${file} and can be restored with Undo`
    );
    throw restoreError;
  }
  const old = await removeReplaced(ctx, r, file, replaced);
  return { safetyFile: file, replacedCopy: old };
}

/**
 * Remove the safety file the bookkeeping row `replaced` named, from the
 * folder recorded for it, once the new one is recorded. Returns its name, or
 * null when there is none this run may remove.
 */
async function removeReplaced(
  ctx: DumpContext,
  r: DumpRestore,
  file: string,
  replaced: Awaited<ReturnType<typeof setPreviousCopy>>
): Promise<string | null> {
  if (!replaced) return null;
  const { d } = r;
  const old = replaced.copyName;
  const folder =
    replaced.copyFolder === null
      ? null
      : deletableBackupFolder(replaced.copyFolder);
  // Its base must be D's, compared as the engine compares names.
  const norm =
    r.engine === "postgres" ? (s: string) => s : (s: string) => s.toLowerCase();
  const base = parseRestoreArtifact(old);
  const ownBase = parseRestoreArtifact(file)?.base;
  // The same name in the same folder is the new file itself.
  if (old === file && folder === ctx.folder) return null;
  if (
    replaced.mechanism !== "dump" ||
    base?.kind !== "safetyDump" ||
    ownBase === undefined ||
    norm(base.base) !== norm(ownBase) ||
    folder === null
  ) {
    await ctx.log(
      `⚠ The previous copy recorded for ${d} was ${old}${replaced.copyFolder ? ` in ${replaced.copyFolder}` : ""}, which is not a safety dump of ${d} in a known folder; left in place`
    );
    return null;
  }
  if (!lockStillHeld(ctx)) {
    // The run has succeeded; without the lock another run may be at work.
    // The file is no longer recorded, so it shows in the backup list.
    await ctx.log(
      `⚠ The lock was lost; the older previous copy ${old} was left in place in ${folder} and now shows in the backup list`
    );
    return old;
  }
  let present: boolean;
  try {
    present = await ctx.fileExists(folder, old);
  } catch (err) {
    await ctx.log(
      `⚠ Could not check whether the older previous copy ${old} is still in ${folder}; left in place: ${message(err)}`
    );
    return old;
  }
  if (!present) {
    await ctx.log(
      `The older previous copy ${old} was not found in ${folder}; nothing to remove`
    );
    return old;
  }
  await ctx.step("Removing older previous copy", async () => {
    try {
      await ctx.removeFiles(folder, [old]);
    } catch (err) {
      // The restore itself is done and the record points to the new file;
      // the old one only costs disk until removed.
      await ctx.log(
        `⚠ The older previous copy ${old} could not be removed from ${folder}: ${message(err)}`
      );
    }
  });
  return old;
}
