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
    unknown: `the state of ${database} and its copies is unknown; check the server's databases`,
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
 * D does not exist while copies or scratch databases of it do (a dropped D
 * kept as a rescue, or a swap that stopped half way): a fresh D would bury
 * them, so the restore waits for someone to look.
 */
export function restoreNeedsReview(
  database: string,
  artifacts: string[]
): CodedRunFailure {
  return new CodedRunFailure(
    "restoreNeedsReview",
    { database, artifacts },
    `${database} does not exist but ${artifacts.join(", ")} do; restore the previous version or remove them before restoring into ${database}`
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
