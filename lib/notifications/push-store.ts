import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type Notification,
  type NotificationPrefs,
  notifications,
  pushSubscriptions,
  sessions,
  users,
} from "@/lib/db/schema";

export type PushTarget = {
  notification: Pick<Notification, "id" | "userId" | "type" | "data" | "href">;
  locale: string | null;
  prefs: NotificationPrefs | null;
  subscriptions: {
    id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
  }[];
};

/**
 * A row with what its push needs: the recipient's locale and preferences and
 * their subscriptions (only `subscriptionIds` when given, for a retry).
 * Null when the row is gone.
 */
export async function loadPushTarget(
  notificationId: string,
  subscriptionIds?: string[]
): Promise<PushTarget | null> {
  const [row] = await db
    .select({
      id: notifications.id,
      userId: notifications.userId,
      type: notifications.type,
      data: notifications.data,
      href: notifications.href,
      locale: users.locale,
      prefs: users.notificationPrefs,
    })
    .from(notifications)
    .innerJoin(users, eq(users.id, notifications.userId))
    .where(eq(notifications.id, notificationId))
    .limit(1);
  if (!row) return null;
  const { locale, prefs, ...notification } = row;
  const subscriptions = await subscriptionsOf(row.userId, subscriptionIds);
  return { notification, locale, prefs, subscriptions };
}

export type UserPushTarget = Omit<PushTarget, "notification">;

/**
 * A user's locale, preferences and subscriptions (only `subscriptionIds`
 * when given, for a retry), for a push that is not one row (a bulk
 * summary). Null when the user is gone.
 */
export async function loadUserPushTarget(
  userId: string,
  subscriptionIds?: string[]
): Promise<UserPushTarget | null> {
  const [user] = await db
    .select({ locale: users.locale, prefs: users.notificationPrefs })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) return null;
  return {
    ...user,
    subscriptions: await subscriptionsOf(userId, subscriptionIds),
  };
}

async function subscriptionsOf(
  userId: string,
  subscriptionIds: string[] | undefined
): Promise<PushTarget["subscriptions"]> {
  if (subscriptionIds?.length === 0) return [];
  return (
    db
      .select({
        id: pushSubscriptions.id,
        endpoint: pushSubscriptions.endpoint,
        p256dh: pushSubscriptions.p256dh,
        auth: pushSubscriptions.auth,
      })
      .from(pushSubscriptions)
      // Only browsers whose sign-in session is still alive: a signed-out or
      // revoked session took its rows with it (cascade), and an expired one
      // lingers until better-auth meets its cookie again.
      .innerJoin(sessions, eq(sessions.id, pushSubscriptions.sessionId))
      .where(
        and(
          eq(pushSubscriptions.userId, userId),
          gt(sessions.expiresAt, new Date()),
          subscriptionIds
            ? inArray(pushSubscriptions.id, subscriptionIds)
            : undefined
        )
      )
  );
}

export async function recordPushSuccess(subscriptionId: string): Promise<void> {
  await db
    .update(pushSubscriptions)
    .set({ lastSuccessAt: new Date(), failureCount: 0 })
    .where(eq(pushSubscriptions.id, subscriptionId));
}

export async function recordPushFailure(subscriptionId: string): Promise<void> {
  await db
    .update(pushSubscriptions)
    .set({
      lastFailureAt: new Date(),
      failureCount: sql`${pushSubscriptions.failureCount} + 1`,
    })
    .where(eq(pushSubscriptions.id, subscriptionId));
}

export async function deletePushSubscription(
  subscriptionId: string
): Promise<void> {
  await db
    .delete(pushSubscriptions)
    .where(eq(pushSubscriptions.id, subscriptionId));
}
