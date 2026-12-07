import { recordActivity, type WriteVia } from "@/lib/activity";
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

/** Writes `database.transactionRolledBack` for a session's transaction. */
export async function recordTransactionEnd(
  session: DbClientSession,
  reason: TransactionEndReason,
  via?: WriteVia
): Promise<void> {
  await recordActivity({
    actorId: session.info.userId,
    action: "database.transactionRolledBack",
    entityType: "environment",
    entityId: session.info.environmentId,
    data: {
      environment: session.info.environmentName,
      database: session.info.database,
      reason,
      ...(via && { viaClient: via.client, viaClientId: via.clientId }),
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
 */
export async function closeDbClientSessions(
  environmentId: string,
  logins?: readonly DbClientLoginKind[]
): Promise<void> {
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
  current = createSessionRegistry({
    timings,
    onTransactionEnded: recordTransactionEnd,
  });
}
