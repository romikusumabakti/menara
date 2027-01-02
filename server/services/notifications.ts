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

/** The caller of a core of their own data: their id is all it needs. */
type Own = Pick<AccessScope, "userId">;

const ownOf = async (): Promise<Own> => ({
  userId: (await requireSession()).user.id,
});

// The caller's own notifications. Every core filters on the scope's user id,
// so another person's row is never read or changed; the session wrappers are
// what the routes call, the cores what the agent actions call too. The rows of
// team chat follow what the scope may open (lib/chat/access): for an agent, or
// somebody acting as the person, no direct conversation exists.

/** The caller's most recent notifications, newest first. */
async function listOthers(scope: Own): Promise<Notification[]> {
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
 * What the caller's bell shows, newest first: their 30 most recent
 * notifications and, beside them, the 10 newest rows of team chat.
 */
export async function listNotificationsFor(
  scope: AccessScope
): Promise<(Notification | ChatNotice)[]> {
  const [others, chat] = await Promise.all([
    listOthers(scope),
    withoutChat("list", [], () => listChatNotices(scope)),
  ]);
  const at = ({ createdAt }: Notification | ChatNotice) =>
    new Date(createdAt).getTime();
  return [...others, ...chat].sort((a, b) => at(b) - at(a));
}

export async function listNotifications(): Promise<
  (Notification | ChatNotice)[]
> {
  return listNotificationsFor(await accessScopeFromSession());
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

async function countOthers(scope: Own): Promise<number> {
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

/** Count of what waits in the caller's bell, for its badge. */
export async function getUnreadNotificationCountFor(
  scope: AccessScope
): Promise<number> {
  const [others, chat] = await Promise.all([
    countOthers(scope),
    withoutChat("count", 0, () => countChatNotices(scope)),
  ]);
  return others + chat;
}

export async function getUnreadNotificationCount(): Promise<number> {
  return getUnreadNotificationCountFor(await accessScopeFromSession());
}

/**
 * Marks one of the caller's notifications read, or takes a row of team chat
 * away unless something came there after `messageId`. Chat itself stays unread,
 * and an administrator acting as the person is refused. `found` is false when
 * the caller has no such notification (someone else's counts as none).
 */
export async function markNotificationReadFor(
  scope: AccessScope,
  id: string,
  messageId?: string
): Promise<{ success: boolean; found: boolean }> {
  try {
    const rows = await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(
        and(eq(notifications.id, id), eq(notifications.userId, scope.userId))
      )
      .returning({ id: notifications.id });
    if (rows.length > 0) return { success: true, found: true };
  } catch (error) {
    console.error(`Failed to mark notification ${id} read:`, error);
    return { success: false, found: false };
  }
  const dismissed = await dismissChatNotices(scope, { id, messageId });
  if (dismissed === "refused") throw await refusal("chatImpersonation");
  return { success: true, found: dismissed === "done" };
}

export async function markNotificationRead(
  id: string,
  messageId?: string
): Promise<{ success: boolean }> {
  const { success } = await markNotificationReadFor(
    await accessScopeFromSession(),
    id,
    messageId
  );
  return { success };
}

export async function markAllNotificationsReadFor(
  scope: AccessScope
): Promise<{ success: boolean }> {
  let success = true;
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
  } catch (error) {
    console.error("Failed to mark all notifications read:", error);
    success = false;
  }
  // Of somebody acting as the person it leaves the rows of chat.
  await dismissChatNotices(scope);
  return { success };
}

export async function markAllNotificationsRead(): Promise<{
  success: boolean;
}> {
  return markAllNotificationsReadFor(await accessScopeFromSession());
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
