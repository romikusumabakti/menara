import { and, count, desc, eq, isNull, sql } from "drizzle-orm";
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

/** The current user's most recent notifications, newest first. */
export async function listNotifications(): Promise<Notification[]> {
  const session = await requireSession();
  try {
    return await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, session.user.id))
      .orderBy(desc(notifications.createdAt))
      .limit(30);
  } catch (error) {
    console.error("Failed to list notifications:", error);
    return [];
  }
}

/** Count of the current user's unread notifications, for the bell badge. */
export async function getUnreadNotificationCount(): Promise<number> {
  const session = await requireSession();
  try {
    const [row] = await db
      .select({ c: count() })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, session.user.id),
          isNull(notifications.readAt)
        )
      );
    return Number(row?.c ?? 0);
  } catch (error) {
    console.error("Failed to count notifications:", error);
    return 0;
  }
}

export async function markNotificationRead(
  id: string
): Promise<{ success: boolean }> {
  const session = await requireSession();
  try {
    await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(
        and(eq(notifications.id, id), eq(notifications.userId, session.user.id))
      );
    return { success: true };
  } catch (error) {
    console.error(`Failed to mark notification ${id} read:`, error);
    return { success: false };
  }
}

export async function markAllNotificationsRead(): Promise<{
  success: boolean;
}> {
  const session = await requireSession();
  try {
    await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(
        and(
          eq(notifications.userId, session.user.id),
          isNull(notifications.readAt)
        )
      );
    return { success: true };
  } catch (error) {
    console.error("Failed to mark all notifications read:", error);
    return { success: false };
  }
}

/** The caller's push choice for every kind, defaults filled in. */
export async function getNotificationPreferences(): Promise<{
  push: Record<NotificationType, boolean>;
}> {
  const session = await requireSession();
  const [row] = await db
    .select({ prefs: users.notificationPrefs })
    .from(users)
    .where(eq(users.id, session.user.id))
    .limit(1);
  return { push: effectivePush(row?.prefs ?? null) };
}

/**
 * Stores the caller's push choice for the kinds in `push`, leaving the other
 * kinds as they were: the change is merged into the stored JSON in one
 * statement, so two switches flipped at once both stick.
 */
export async function setNotificationPreferences(
  push: Partial<Record<NotificationType, boolean>>
): Promise<{ push: Record<NotificationType, boolean> }> {
  const session = await requireSession();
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
    .where(eq(users.id, session.user.id))
    .returning({ prefs: users.notificationPrefs });
  return { push: effectivePush(row?.prefs ?? null) };
}

function effectivePush(
  prefs: NotificationPrefs | null
): Record<NotificationType, boolean> {
  return Object.fromEntries(
    NOTIFICATION_TYPES.map((kind) => [kind, pushEnabled(prefs, kind)])
  ) as Record<NotificationType, boolean>;
}
