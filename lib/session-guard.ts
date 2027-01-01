import type { drizzleAdapter } from "better-auth/adapters/drizzle";
import { eq, or, type SQL } from "drizzle-orm";
import { isBanned } from "@/lib/access";
import type { db } from "@/lib/db";
import { sessions } from "@/lib/db/schema";
import { canOrg } from "@/lib/permissions";
import { IMPERSONATION_METHOD } from "@/lib/sign-in-method";

// A session is only as good as the accounts behind it: its user, and for an
// impersonation (the admin plugin's `impersonatedBy`) also the administrator
// who holds it. better-auth checks a ban when a session is created, and ends
// sessions by their user alone, so an impersonation would outlive the
// administrator's own access.
//
// better-auth has no hook on reading a session, and its own endpoints resolve
// one without going through /get-session. Both paths meet at the database
// adapter, so the rules are applied there (guardSessions).

type CreateAdapter = ReturnType<typeof drizzleAdapter>;
type Adapter = ReturnType<CreateAdapter>;
type Where = Parameters<Adapter["deleteMany"]>[0]["where"];

type Account = {
  role?: string | null;
  banned: boolean | null;
  banExpires: Date | null;
};
type ResolvedSession = {
  createdAt: Date;
  impersonatedBy?: string | null;
  signInMethod?: string | null;
  user: Account | null;
};

/** How long an impersonation lasts, counted from its start. */
export const IMPERSONATION_SECONDS = 60 * 60;

/** Whether an account with this role may impersonate people. */
export function mayImpersonate(role: string | null | undefined): boolean {
  return canOrg(role, { user: ["impersonate"] });
}

async function isLive(
  session: ResolvedSession,
  loadAccount: (id: string) => Promise<Account | null>
): Promise<boolean> {
  if (session.user && isBanned(session.user)) return false;
  if (!session.impersonatedBy) {
    // Deleting the administrator clears `impersonatedBy` (ON DELETE SET
    // NULL); what is left is not the person's own session.
    return session.signInMethod !== IMPERSONATION_METHOD;
  }
  // Its age decides, not `expiresAt`: a row could be extended before
  // guardSessions refused that.
  const age = Date.now() - session.createdAt.getTime();
  if (age >= IMPERSONATION_SECONDS * 1000) return false;
  const holder = await loadAccount(session.impersonatedBy);
  return holder !== null && !isBanned(holder) && mayImpersonate(holder.role);
}

/** `userId = x` alone, how better-auth ends every session of a user. */
function allSessionsOf(where: Where) {
  const [only, ...rest] = where;
  return only?.field === "userId" &&
    (only.operator ?? "eq") === "eq" &&
    rest.length === 0
    ? only.value
    : undefined;
}

/**
 * The database adapter with the session rules applied:
 *
 * - a session whose user is banned, or whose impersonating administrator is
 *   banned, gone or no longer allowed to impersonate, is absent. The user is
 *   already read with the session; only an impersonation costs one more read,
 *   by primary key;
 * - an impersonation is never extended. better-auth extends a session unless
 *   the browser sends the `dont_remember` cookie, which a browser can omit;
 * - ending every session of a user (a ban, a delete, a revoke) also ends the
 *   impersonations they hold.
 *
 * The adapter is changed in place, which covers better-auth's transactions only
 * because lib/auth leaves the Drizzle adapter's `transaction` option off:
 * better-auth then hands this same object to the work inside one. With the
 * option on, Drizzle builds a new adapter for each transaction, without these
 * rules. Turning it on means wrapping `adapter.transaction` here as well, to
 * apply them to the adapter its callback gets.
 */
export function guardSessions(create: CreateAdapter): CreateAdapter {
  return (options) => {
    const adapter = create(options);
    const { findOne, update, deleteMany } = adapter;

    adapter.findOne = async <T>(query: Parameters<typeof findOne>[0]) => {
      const found = await findOne<T>(query);
      if (!found || query.model !== "session" || !query.join?.user) {
        return found;
      }
      const live = await isLive(found as unknown as ResolvedSession, (id) =>
        findOne<Account>({
          model: "user",
          where: [{ field: "id", value: id }],
          select: ["role", "banned", "banExpires"],
        })
      );
      return live ? found : null;
    };

    adapter.update = async <T>(query: Parameters<typeof update>[0]) => {
      if (query.model !== "session" || !("expiresAt" in query.update)) {
        return update<T>(query);
      }
      const extended = await update<T>({
        ...query,
        where: [...query.where, { field: "impersonatedBy", value: null }],
      });
      if (extended) return extended;
      // An impersonation, or a session that is gone: the rest of the update.
      const { expiresAt: _, ...rest } = query.update;
      return update<T>({ ...query, update: rest });
    };

    adapter.deleteMany = ({ model, where }) => {
      const userId = model === "session" ? allSessionsOf(where) : undefined;
      if (userId === undefined) return deleteMany({ model, where });
      return deleteMany({
        model,
        where: [
          { field: "userId", value: userId, connector: "OR" },
          { field: "impersonatedBy", value: userId, connector: "OR" },
        ],
      });
    };

    return adapter;
  };
}

/** Every session a user can act through: their own and their impersonations. */
export function sessionsHeldBy(userId: string): SQL | undefined {
  return or(eq(sessions.userId, userId), eq(sessions.impersonatedBy, userId));
}

/** Ends the impersonations a user holds, leaving their own sessions. */
export async function endImpersonationsBy(
  executor: Pick<typeof db, "delete">,
  userId: string
): Promise<void> {
  await executor.delete(sessions).where(eq(sessions.impersonatedBy, userId));
}
