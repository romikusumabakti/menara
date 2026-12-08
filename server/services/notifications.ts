import { and, count, desc, eq, isNull, sql } from "drizzle-orm";
import type { AccessScope } from "@/lib/access-scope";
import { requireSession } from "@/lib/auth-session";
import { db } from "@/lib/db";
import {
  NOTIFICATION_TYPES,
  type Notification,
  type NotificationPrefs,
  type NotificationType,
  notifications,
  users,
} from "@/lib/db/schema";
import { pushEnabled } from "@/lib/notifications/prefs";

/** The caller of an own-data core: their id is all it needs. */
type Own = Pick<AccessScope, "userId">;

const ownOf = async (): Promise<Own> => ({
  userId: (await requireSession()).user.id,
});

// The caller's own notifications. Every core filters on the scope's user id,
// so another person's row is never read or changed; the session wrappers below
// are what the routes call, the cores what the agent actions call too.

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

/** The current user's most recent notifications, newest first. */
export async function listNotifications(): Promise<Notification[]> {
  return listNotificationsFor(await ownOf());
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

/** Count of the current user's unread notifications, for the bell badge. */
export async function getUnreadNotificationCount(): Promise<number> {
  return getUnreadNotificationCountFor(await ownOf());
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

export async function markNotificationRead(
  id: string
): Promise<{ success: boolean }> {
  const { success } = await markNotificationReadFor(await ownOf(), id);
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
  return markAllNotificationsReadFor(await ownOf());
}

/** The caller's push choice for every kind, defaults filled in. */
export async function getNotificationPreferencesFor(scope: Own): Promise<{
  push: Record<NotificationType, boolean>;
}> {
  const [row] = await db
    .select({ prefs: users.notificationPrefs })
    .from(users)
    .where(eq(users.id, scope.userId))
    .limit(1);
  return { push: effectivePush(row?.prefs ?? null) };
}

export async function getNotificationPreferences(): Promise<{
  push: Record<NotificationType, boolean>;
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
  push: Partial<Record<NotificationType, boolean>>
): Promise<{ push: Record<NotificationType, boolean> }> {
  const patch: NotificationPrefs = {};
  for (const kind of NOTIFICATION_TYPES) {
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
  push: Partial<Record<NotificationType, boolean>>
): Promise<{ push: Record<NotificationType, boolean> }> {
  return setNotificationPreferencesFor(await ownOf(), push);
}

function effectivePush(
  prefs: NotificationPrefs | null
): Record<NotificationType, boolean> {
  return Object.fromEntries(
    NOTIFICATION_TYPES.map((kind) => [kind, pushEnabled(prefs, kind)])
  ) as Record<NotificationType, boolean>;
}
