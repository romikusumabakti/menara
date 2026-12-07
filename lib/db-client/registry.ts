import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import type { DbClientLoginKind } from "@/lib/db-client/access";
import {
  createSessionRegistry,
  type DbClientSession,
  type SessionRegistry,
  type TransactionEndReason,
} from "@/lib/db-client/sessions";

// The app process's one DB client session registry (lib/db-client/sessions),
// with the activity row every rollback the user didn't ask for writes. Kept
// apart from the cores (server/services/db-client) so turning a login off
// (DB client access, the read-only login) and a teardown can close the
// environment's sessions without importing the cores.

let current: SessionRegistry = createSessionRegistry({
  onTransactionEnded: recordTransactionEnd,
});

export function dbClientSessions(): SessionRegistry {
  return current;
}

const ALL_LOGINS: readonly DbClientLoginKind[] = ["full", "data", "read"];

// Bumped per environment and login each time closeDbClientSessions runs: a
// session that finishes opening for a caller who checked access before the
// bump is closed at once (SessionClosedWhileOpening).
let epochs = new Map<string, number>();
const epochKey = (environmentId: string, login: DbClientLoginKind) =>
  `${environmentId}|${login}`;

/** The environment's close count for `login` (see closeDbClientSessions). */
export function dbClientEpoch(
  environmentId: string,
  login: DbClientLoginKind
): number {
  return epochs.get(epochKey(environmentId, login)) ?? 0;
}

/**
 * The via a session's transaction row records: the call's, else (an idle
 * rollback, a close) the agent's whose session it is; a person's none.
 */
const viaOf = (session: DbClientSession, via: WriteVia | undefined) =>
  via ?? session.info.agent?.via;

/** Writes `database.transactionRolledBack` for a session's transaction. */
export async function recordTransactionEnd(
  session: DbClientSession,
  reason: TransactionEndReason,
  via?: WriteVia
): Promise<void> {
  session.txEndsRecorded += 1;
  await recordActivity({
    actorId: session.info.userId,
    action: "database.transactionRolledBack",
    entityType: "environment",
    entityId: session.info.environmentId,
    data: {
      environment: session.info.environmentName,
      database: session.info.database,
      reason,
      ...viaActivityData(viaOf(session, via)),
    },
  });
}

/** Writes `database.transactionCommitted` for a session's transaction. */
export async function recordTransactionCommit(
  session: DbClientSession,
  via?: WriteVia
): Promise<void> {
  session.txEndsRecorded += 1;
  await recordActivity({
    actorId: session.info.userId,
    action: "database.transactionCommitted",
    entityType: "environment",
    entityId: session.info.environmentId,
    data: {
      environment: session.info.environmentName,
      database: session.info.database,
      ...viaActivityData(viaOf(session, via)),
    },
  });
}

/**
 * Closes a session now: a running statement is cancelled first, an open
 * transaction rolled back and recorded (`reason`).
 */
export async function forceCloseSession(
  session: DbClientSession,
  reason: TransactionEndReason = "sessionClosed"
): Promise<void> {
  if (session.busy) {
    session.cancelRequested = true;
    await session.handle.cancel().catch(() => {});
  }
  await current.close(session, reason);
}

/**
 * Closes the environment's sessions (of `logins`, else all): when DB client
 * access or the read-only login is turned off, and when a teardown starts.
 * Sessions still opening for a caller who checked access before this are
 * closed as soon as they open.
 */
export async function closeDbClientSessions(
  environmentId: string,
  logins?: readonly DbClientLoginKind[]
): Promise<void> {
  for (const login of logins ?? ALL_LOGINS) {
    const key = epochKey(environmentId, login);
    epochs.set(key, (epochs.get(key) ?? 0) + 1);
  }
  const closing = current
    .list()
    .filter(
      (s) =>
        s.info.environmentId === environmentId &&
        (!logins || logins.includes(s.info.login))
    );
  await Promise.all(closing.map((s) => forceCloseSession(s)));
}

/** Closes every session and starts a new registry with `timings` (tests). */
export async function resetDbClientRegistryForTests(
  timings: { txIdleMs?: number; sessionIdleMs?: number } = {}
): Promise<void> {
  await current.closeAll();
  epochs = new Map();
  current = createSessionRegistry({
    timings,
    onTransactionEnded: recordTransactionEnd,
  });
}
