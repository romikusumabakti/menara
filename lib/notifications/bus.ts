import type IORedis from "ioredis";
import { createRedisConnection } from "@/lib/queue";

/**
 * The Valkey pub/sub channel that announces each new inbox row, so open tabs
 * refresh their bell. A message carries ids only ({ userId, id }); readers
 * fetch the row through the API, which applies its own access rules.
 */
export const NOTIFICATIONS_CHANNEL = "notifications";

export type NotificationBusMessage = { userId: string; id: string };

// One publisher connection per process, opened on first use.
let publisher: IORedis | undefined;

/** Announce a new row. Rejects on failure; callers treat it as best effort. */
export async function publishNotification(
  message: NotificationBusMessage
): Promise<void> {
  publisher ??= createRedisConnection();
  await publisher.publish(NOTIFICATIONS_CHANNEL, JSON.stringify(message));
}
