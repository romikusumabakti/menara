import * as React from "react";

// When the browser last heard from each DB client session (one per user,
// environment and database on the server), and whether it then held a
// transaction. Every call in web/api/db-client.ts that ran on the session
// records here (reads, runs, the object list, grid edits, commit and
// rollback), whichever tab made it, so the Data tab's banner counts down the
// server's idle rollback from the session's real last activity.

export type DbSessionActivity = {
  // Date.now() of the last answer that reached the session.
  at: number;
  // The session's transaction then; null when the answer doesn't say.
  inTransaction: boolean | null;
};

type Target = { environmentId: string; database: string };

const keyOf = (target: Target) =>
  `${target.environmentId}\u0000${target.database}`;

const activity = new Map<string, DbSessionActivity>();
const listeners = new Set<() => void>();

export function recordDbSessionActivity(
  target: Target,
  inTransaction?: boolean | null
): void {
  const key = keyOf(target);
  // An answer that doesn't say (the object list) keeps what was known.
  activity.set(key, {
    at: Date.now(),
    inTransaction: inTransaction ?? activity.get(key)?.inTransaction ?? null,
  });
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The session's last known activity (re-renders when it changes). */
export function useDbSessionActivity(target: Target): DbSessionActivity | null {
  const key = keyOf(target);
  return React.useSyncExternalStore(
    subscribe,
    () => activity.get(key) ?? null,
    () => null
  );
}

export function resetDbSessionActivityForTests(): void {
  activity.clear();
}
