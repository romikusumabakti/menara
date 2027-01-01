import { queryOptions } from "@tanstack/react-query";
import {
  type InferRequestType,
  type InferResponseType,
  parseResponse,
} from "hono/client";
import type { ChatNotice } from "@/lib/chat/types";
import type { NotificationKind } from "@/lib/db/schema";
import { api, NO_REFETCH, orFailure } from "@/web/api/client";
import { queryClient, refetchChanged } from "@/web/query-client";

const routes = api.api.notifications;

/**
 * The bell: its rows, newest first and those of team chat among them, and how
 * many unread ones there are in all. Read together, so that the number never
 * shows without its rows or outlasts them.
 */
export const bellQuery = () =>
  queryOptions({
    queryKey: ["notifications", "bell"],
    queryFn: async () => {
      const [rows, unread] = await Promise.all([
        parseResponse(routes["list-notifications"].$get()),
        parseResponse(routes["get-unread-notification-count"].$get()),
      ]);
      return { rows, unread };
    },
  });

type BellAnswer = InferResponseType<
  (typeof routes)["list-notifications"]["$get"]
>;

/** A row of the bell: a notification, or what is unread somewhere in chat. */
export type BellRow = BellAnswer[number];
export type Notification = Exclude<BellRow, ChatNotice>;

export const isChatNotice = (row: BellRow): row is ChatNotice =>
  "conversation" in row;

/** A row of team chat is there only while something is unread. */
export const isUnread = (row: BellRow): boolean =>
  isChatNotice(row) || !row.readAt;

/**
 * After a mark was stored: the rest of the page follows on its own. The bell
 * is left to whoever marked, who waits for it.
 */
const refetchRest = () =>
  void refetchChanged(queryClient, { except: "notifications" });

/**
 * Marks a notification read, or clears a row of team chat, which goes only if
 * nothing came after `messageId`. Resolves once it is stored.
 */
export async function markNotificationRead(id: string, messageId?: string) {
  return orFailure(
    async () => {
      const answer = await parseResponse(
        routes["mark-notification-read"].$post(
          { json: { id, messageId } },
          NO_REFETCH
        )
      );
      refetchRest();
      return answer;
    },
    () => ({ success: false }) as const
  );
}

/** As `markNotificationRead`, for all of them. */
export async function markAllNotificationsRead() {
  return orFailure(
    async () => {
      const answer = await parseResponse(
        routes["mark-all-notifications-read"].$post(undefined, NO_REFETCH)
      );
      refetchRest();
      return answer;
    },
    () => ({ success: false }) as const
  );
}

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
  kind: NotificationKind,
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
