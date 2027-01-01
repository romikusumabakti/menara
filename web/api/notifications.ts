import { queryOptions } from "@tanstack/react-query";
import { type InferRequestType, parseResponse } from "hono/client";
import type { ChatNotice } from "@/lib/chat/types";
import type { NotificationType } from "@/lib/db/schema";
import { api, NO_REFETCH, orFailure, type PostJson } from "@/web/api/client";
import { queryClient } from "@/web/query-client";

const routes = api.api.notifications;
type Body<K extends keyof typeof routes> = PostJson<typeof routes, K>;

export async function listNotifications() {
  return parseResponse(routes["list-notifications"].$get());
}

export const listNotificationsQuery = (
  ...args: Parameters<typeof listNotifications>
) =>
  queryOptions({
    queryKey: ["notifications", "listNotifications", args],
    queryFn: () => listNotifications(...args),
    select: withoutChat,
  });

/** The rows of team chat are left out until the bell can show them. */
function withoutChat(rows: Awaited<ReturnType<typeof listNotifications>>) {
  return rows.filter((row): row is Notification => !("conversation" in row));
}

export async function getUnreadNotificationCount() {
  return parseResponse(routes["get-unread-notification-count"].$get());
}

export const getUnreadNotificationCountQuery = (
  ...args: Parameters<typeof getUnreadNotificationCount>
) =>
  queryOptions({
    queryKey: ["notifications", "getUnreadNotificationCount", args],
    queryFn: () => getUnreadNotificationCount(...args),
  });

export async function markNotificationRead(
  id: Body<"mark-notification-read">["id"]
) {
  return orFailure(
    () =>
      parseResponse(routes["mark-notification-read"].$post({ json: { id } })),
    () => ({ success: false }) as const
  );
}

export async function markAllNotificationsRead() {
  return orFailure(
    () => parseResponse(routes["mark-all-notifications-read"].$post()),
    () => ({ success: false }) as const
  );
}

export type Notification = Exclude<
  Awaited<ReturnType<typeof listNotifications>>[number],
  ChatNotice
>;

/** The caller's push choice for every kind (defaults filled in). */
export async function getNotificationPreferences() {
  return parseResponse(routes.preferences.$get());
}

export const getNotificationPreferencesQuery = () =>
  queryOptions({
    queryKey: ["notifications", "getNotificationPreferences"],
    queryFn: getNotificationPreferences,
  });

/**
 * Turns push for one kind on or off; resolves `{ success }`. The switch shows
 * the change at once, so only the preferences entry is refreshed, not every
 * query on the page.
 */
export async function setNotificationPush(
  kind: NotificationType,
  push: boolean
): Promise<{ success: boolean }> {
  return orFailure<{ success: boolean }>(
    async () => {
      await parseResponse(
        routes.preferences.$put(
          { json: { push: { [kind]: push } } },
          NO_REFETCH
        )
      );
      void queryClient.invalidateQueries({
        queryKey: getNotificationPreferencesQuery().queryKey,
      });
      return { success: true };
    },
    () => ({ success: false })
  );
}

/** The VAPID public key this browser subscribes with. */
export async function getVapidPublicKey() {
  return parseResponse(routes["vapid-public-key"].$get());
}

/**
 * Stores this browser's subscription (`PushSubscription.toJSON()`) for the
 * signed-in user. Nothing on screen shows it, so no refetch follows; rejects
 * with the ApiError (`pushEndpointInvalid`, `pushEndpointTaken`) when
 * refused. `refresh` (the re-send on app load) never takes another
 * account's endpoint over; only Enable (`enable`) may.
 */
export async function saveDeviceSubscription(
  subscription: Omit<
    InferRequestType<(typeof routes.subscriptions)["$post"]>["json"],
    "mode"
  >,
  mode: "enable" | "refresh" = "enable"
) {
  return parseResponse(
    routes.subscriptions.$post({ json: { ...subscription, mode } }, NO_REFETCH)
  );
}

/** Forgets this browser's subscription; `{ removed }`. */
export async function removeDeviceSubscription(endpoint: string) {
  return parseResponse(
    routes.subscriptions.$delete({ json: { endpoint } }, NO_REFETCH)
  );
}

/**
 * Pushes the fixed test message to this browser. Rejects with the ApiError:
 * `pushSubscriptionNotFound`, `pushSubscriptionGone`, `pushTestFailed`.
 */
export async function sendTestNotification(endpoint: string) {
  return parseResponse(routes.test.$post({ json: { endpoint } }, NO_REFETCH));
}
