import { CodedRunFailure } from "@/lib/jobs/coded-run-failure";

/**
 * What a failed swap left behind:
 * - unchanged: nothing was renamed, the original database is still live;
 * - restored: some renames had happened and were renamed back, so the
 *   original database is live again;
 * - unknown: the names on the server could not be read or match no known
 *   state, so someone has to look at the server's databases.
 */
export type SwapFailureState = "restored" | "unchanged" | "unknown";

export function restoreSwapFailed(
  state: SwapFailureState,
  database: string,
  cause: unknown
): CodedRunFailure {
  const detail =
    cause instanceof Error
      ? cause.message
      : cause == null
        ? "the server reports other names than expected"
        : String(cause);
  const what = {
    unchanged: `${database} is unchanged`,
    restored: `the renames were undone and ${database} is the original database again`,
    unknown: `the state of ${database} and its copies is unknown; do not restore again before checking the server's databases`,
  }[state];
  return new CodedRunFailure(
    "restoreSwapFailed",
    { state },
    `Swapping the restored database in failed: ${what} (${detail})`
  );
}

/**
 * A database that has one of the names a restore of D uses, which Menara
 * cannot prove is its own copy: it is never overwritten or dropped.
 */
export function restoreNameReserved(name: string): CodedRunFailure {
  return new CodedRunFailure(
    "restoreNameReserved",
    { name },
    `A database named ${name} already exists and is not a previous copy Menara recorded; rename or remove it first`
  );
}

/**
 * A restore meant to create D (an agent's restore into a new database)
 * found D on the server under the location lock: nothing is replaced.
 */
export function restoreTargetExists(database: string): CodedRunFailure {
  return new CodedRunFailure(
    "restoreTargetExists",
    { database },
    `${database} already exists; a restore into a new database never replaces one`
  );
}

/**
 * Why a run stops for someone to look:
 * - missing: D does not exist while copies or scratch databases of it do (a
 *   dropped D kept as a rescue, or a swap that stopped half way): a fresh D
 *   would bury them;
 * - rerun: the run was delivered again after Menara's worker stopped during
 *   it (its log or the recorded copy shows it already ran): repeating it
 *   could replace the only copy of the data as it was before;
 * - interrupted: the worker stopped while the run was in progress (the boot
 *   sweep, lib/db-restore/runs);
 * - unfinished: D's safety-dump copy was saved by a restore that did not
 *   succeed, so D may be half restored: a new restore would replace the only
 *   version from before it (Undo or delete the copy first).
 */
export type ReviewReason = "missing" | "rerun" | "interrupted" | "unfinished";

export function restoreNeedsReview(
  database: string,
  artifacts: string[],
  reason: ReviewReason = "missing"
): CodedRunFailure {
  const message = {
    missing: `${database} does not exist but ${artifacts.join(", ")} do; restore the previous version or remove them before restoring into ${database}`,
    rerun: `This run was delivered again after Menara's worker stopped during it and was not repeated: the first attempt may already have changed ${database || "the database"}. Check the database and its previous version before starting a new run`,
    interrupted:
      "Menara's worker stopped while this run was in progress, so it may have stopped part way. Check the database and its previous version before starting a new run",
    unfinished: `The previous version ${artifacts.join(", ")} of ${database} was saved by a restore that did not finish, so ${database} may be half restored; restoring again would replace that saved version. Undo restore to go back to it, or delete the previous version first`,
  }[reason];
  return new CodedRunFailure(
    "restoreNeedsReview",
    { database, artifacts, reason },
    message
  );
}

/** Another restore, undo or delete of the same database is running. */
export function restoreLocationBusy(database: string): CodedRunFailure {
  return new CodedRunFailure(
    "restoreLocationBusy",
    { database },
    `Another restore of ${database} is running; try again when it has finished`
  );
}

/**
 * The plain SQL dump switches or creates databases itself (a \connect,
 * CREATE DATABASE or DROP DATABASE line), which a restore into a scratch
 * database cannot honour. Menara's own dumps never contain them.
 */
export function restoreDumpUnsupported(statement: string): CodedRunFailure {
  return new CodedRunFailure(
    "restoreDumpUnsupported",
    { statement },
    `The dump contains ${statement}, which a database restore does not run; use a dump of a single database without it`
  );
}

/**
 * Sessions kept reconnecting to D through every swap attempt; D was not
 * changed.
 */
export function restoreSwapBusy(
  database: string,
  attempts: number
): CodedRunFailure {
  return new CodedRunFailure(
    "restoreSwapBusy",
    { database, attempts },
    `${database} stayed busy through ${attempts} attempts to swap the restored database in; ${database} is unchanged. Stop the application or try again`
  );
}

/**
 * The session holding the location lock was lost mid-run, so the run stops
 * before its next destructive step.
 */
export function restoreLocationLockLost(database: string): CodedRunFailure {
  return new CodedRunFailure(
    "restoreLocationLockLost",
    { database },
    `The lock on ${database} was lost (Menara's database connection dropped); the restore stopped before changing anything else. Try again`
  );
}

/**
 * The safety dump's file name is already taken in the backup folder (a
 * restore in the same second, or an undo whose source is that very file):
 * dumping would overwrite it, so the restore does not start.
 */
export function restoreSafetyNameTaken(file: string): CodedRunFailure {
  return new CodedRunFailure(
    "restoreSafetyNameTaken",
    { file },
    `${file} already exists in the backup folder or is the file being restored; the restore did not start. Try again in a few seconds`
  );
}

/**
 * A shared database binding whose database host is gone: where its copies
 * live cannot be told, so nothing that keeps or removes one runs.
 */
export function restoreLocationUnknown(): CodedRunFailure {
  return new CodedRunFailure(
    "restoreLocationUnknown",
    {},
    "The shared database has no database host, so where its previous copy lives is unknown; fix the environment's database settings first"
  );
}

/** No previous copy is recorded for the database (or not one of this kind). */
export function previousCopyNotFound(database: string): CodedRunFailure {
  return new CodedRunFailure(
    "previousCopyNotFound",
    { database },
    `${database} has no previous version recorded`
  );
}

/**
 * The recorded previous copy is no longer on the server (dropped or removed
 * outside Menara): its record was removed, nothing else changed.
 */
export function previousCopyStale(
  database: string,
  copy: string
): CodedRunFailure {
  return new CodedRunFailure(
    "previousCopyStale",
    { database, copy },
    `The previous version of ${database} (${copy}) is no longer on the server; its record was removed and nothing else changed`
  );
}

/**
 * What a failed undo left behind, as restoreSwapFailed words a failed swap:
 * unchanged, renamed back, or unknown.
 */
export function restoreUndoFailed(
  state: SwapFailureState,
  database: string,
  cause: unknown
): CodedRunFailure {
  const detail =
    cause instanceof Error
      ? cause.message
      : cause == null
        ? "the server reports other names than expected"
        : String(cause);
  const what = {
    unchanged: `${database} and its previous version are unchanged`,
    restored: `the renames were undone and ${database} and its previous version are as they were`,
    unknown: `the state of ${database} and its previous version is unknown; check the server's databases`,
  }[state];
  return new CodedRunFailure(
    "restoreUndoFailed",
    { state },
    `Undoing the restore of ${database} failed: ${what} (${detail})`
  );
}

/**
 * A rename onto a database name that already has a previous copy recorded
 * (a dropped database kept as a rescue): the renamed database would inherit
 * someone else's previous version.
 */
export function previousCopyExists(database: string): CodedRunFailure {
  return new CodedRunFailure(
    "previousCopyExists",
    { database },
    `${database} already has a previous version recorded; delete it or choose another name`
  );
}

/**
 * The database is the previous version Menara keeps for another database:
 * it is undone or deleted from there, never dropped, renamed or used as a
 * target directly.
 */
export function databaseIsPreviousCopy(
  database: string,
  of: string
): CodedRunFailure {
  return new CodedRunFailure(
    "databaseIsPreviousCopy",
    { database, of },
    `${database} is the previous version of ${of}, kept by a restore; undo or delete it from ${of}`
  );
}

/**
 * Renaming a database together with its previous copy failed; the state says
 * whether both kept their names, were renamed back, or are unknown.
 */
export function databaseRenameFailed(
  state: SwapFailureState,
  from: string,
  to: string,
  cause: unknown
): CodedRunFailure {
  const detail =
    cause instanceof Error
      ? cause.message
      : cause == null
        ? "the server reports other names than expected"
        : String(cause);
  const what = {
    unchanged: `${from} and its previous version are unchanged`,
    restored: `the renames were undone; ${from} and its previous version keep their names`,
    unknown: `the names of ${from}, ${to} and their previous versions are unknown; check the server's databases`,
  }[state];
  return new CodedRunFailure(
    "databaseRenameFailed",
    { state, from, to },
    `Renaming ${from} to ${to} failed: ${what} (${detail})`
  );
}
