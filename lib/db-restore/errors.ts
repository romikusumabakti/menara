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
