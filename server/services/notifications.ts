import { and, count, desc, eq, isNull, sql } from "drizzle-orm";
import { type AccessScope, accessScopeFromSession } from "@/lib/access-scope";
import { requireSession } from "@/lib/auth-session";
import {
  countChatNotices,
  dismissChatNotices,
  listChatNotices,
} from "@/lib/chat/notices";
import type { ChatNotice } from "@/lib/chat/types";
import { db } from "@/lib/db";
import {
  NOTIFICATION_KINDS,
  type Notification,
  type NotificationKind,
  type NotificationPrefs,
  notifications,
  users,
} from "@/lib/db/schema";
import { pushEnabled } from "@/lib/notifications/prefs";
import { refusal } from "@/server/services/chat";

/** The caller of an own-data core: their id is all it needs. */
type Own = Pick<AccessScope, "userId">;

const ownOf = async (): Promise<Own> => ({
  userId: (await requireSession()).user.id,
});

// The caller's own notifications. Every core filters on the scope's user id,
// so another person's row is never read or changed; the session wrappers below
// are what the routes call, the cores what the agent actions call too. Team
// chat is only in the wrappers: an agent's list, count, and marks know
// nothing of it.

/** The caller's most recent notifications, newest first. */
export async function listNotificationsFor(
  scope: Own
): Promise<Notification[]> {
  try {
    return await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, scope.userId))
      .orderBy(desc(notifications.createdAt))
      .limit(30);
  } catch (error) {
    console.error("Failed to list notifications:", error);
    return [];
  }
}

/**
 * What the current user's bell shows, newest first: their 30 most recent
 * notifications and, beside them, the 10 newest rows of team chat.
 */
export async function listNotifications(): Promise<
  (Notification | ChatNotice)[]
> {
  const scope = await accessScopeFromSession();
  const [others, chat] = await Promise.all([
    listNotificationsFor(scope),
    withoutChat("list", [], () => listChatNotices(scope)),
  ]);
  const at = ({ createdAt }: Notification | ChatNotice) =>
    new Date(createdAt).getTime();
  return [...others, ...chat].sort((a, b) => at(b) - at(a));
}

/** A failure of chat costs the bell its chat rows, never the others. */
async function withoutChat<T>(
  what: string,
  fallback: T,
  read: () => Promise<T>
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    console.error(`Failed to ${what} chat notices:`, error);
    return fallback;
  }
}

/** Count of the caller's unread notifications, for the bell badge. */
export async function getUnreadNotificationCountFor(
  scope: Own
): Promise<number> {
  try {
    const [row] = await db
      .select({ c: count() })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, scope.userId),
          isNull(notifications.readAt)
        )
      );
    return Number(row?.c ?? 0);
  } catch (error) {
    console.error("Failed to count notifications:", error);
    return 0;
  }
}

/** Count of what waits in the current user's bell, for its badge. */
export async function getUnreadNotificationCount(): Promise<number> {
  const scope = await accessScopeFromSession();
  const [others, chat] = await Promise.all([
    getUnreadNotificationCountFor(scope),
    withoutChat("count", 0, () => countChatNotices(scope)),
  ]);
  return others + chat;
}

/**
 * Marks one of the caller's notifications read. `found` is false when the
 * caller has no such notification (someone else's counts as none).
 */
export async function markNotificationReadFor(
  scope: Own,
  id: string
): Promise<{ success: boolean; found: boolean }> {
  try {
    const rows = await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(
        and(eq(notifications.id, id), eq(notifications.userId, scope.userId))
      )
      .returning({ id: notifications.id });
    return { success: true, found: rows.length > 0 };
  } catch (error) {
    console.error(`Failed to mark notification ${id} read:`, error);
    return { success: false, found: false };
  }
}

/**
 * Marks a notification read, or takes a row of team chat away unless something
 * came there after `messageId`. Chat itself stays unread, and an administrator
 * acting as the person is refused.
 */
export async function markNotificationRead(
  id: string,
  messageId?: string
): Promise<{ success: boolean }> {
  const scope = await accessScopeFromSession();
  const { success, found } = await markNotificationReadFor(scope, id);
  if (found || !success) return { success };
  if ((await dismissChatNotices(scope, { id, messageId })) === "refused") {
    throw await refusal("chatImpersonation");
  }
  return { success };
}

export async function markAllNotificationsReadFor(
  scope: Own
): Promise<{ success: boolean }> {
  try {
    await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(
        and(
          eq(notifications.userId, scope.userId),
          isNull(notifications.readAt)
        )
      );
    return { success: true };
  } catch (error) {
    console.error("Failed to mark all notifications read:", error);
    return { success: false };
  }
}

export async function markAllNotificationsRead(): Promise<{
  success: boolean;
}> {
  const scope = await accessScopeFromSession();
  const marked = await markAllNotificationsReadFor(scope);
  // Of somebody acting as the person it leaves the rows of chat.
  await dismissChatNotices(scope);
  return marked;
}

/** The caller's push choice for every kind, defaults filled in. */
export async function getNotificationPreferencesFor(scope: Own): Promise<{
  push: Record<NotificationKind, boolean>;
}> {
  const [row] = await db
    .select({ prefs: users.notificationPrefs })
    .from(users)
    .where(eq(users.id, scope.userId))
    .limit(1);
  return { push: effectivePush(row?.prefs ?? null) };
}

export async function getNotificationPreferences(): Promise<{
  push: Record<NotificationKind, boolean>;
}> {
  return getNotificationPreferencesFor(await ownOf());
}

/**
 * Stores the caller's push choice for the kinds in `push`, leaving the other
 * kinds as they were: the change is merged into the stored JSON in one
 * statement, so two switches flipped at once both stick.
 */
export async function setNotificationPreferencesFor(
  scope: Own,
  push: Partial<Record<NotificationKind, boolean>>
): Promise<{ push: Record<NotificationKind, boolean> }> {
  const patch: NotificationPrefs = {};
  for (const kind of NOTIFICATION_KINDS) {
    const value = push[kind];
    if (typeof value === "boolean") patch[kind] = { push: value };
  }
  const [row] = await db
    .update(users)
    .set({
      notificationPrefs: sql`coalesce(${users.notificationPrefs}, '{}'::jsonb) || ${JSON.stringify(patch)}::text::jsonb`,
    })
    .where(eq(users.id, scope.userId))
    .returning({ prefs: users.notificationPrefs });
  return { push: effectivePush(row?.prefs ?? null) };
}

export async function setNotificationPreferences(
  push: Partial<Record<NotificationKind, boolean>>
): Promise<{ push: Record<NotificationKind, boolean> }> {
  return setNotificationPreferencesFor(await ownOf(), push);
}

function effectivePush(
  prefs: NotificationPrefs | null
): Record<NotificationKind, boolean> {
  return Object.fromEntries(
    NOTIFICATION_KINDS.map((kind) => [kind, pushEnabled(prefs, kind)])
  ) as Record<NotificationKind, boolean>;
}
