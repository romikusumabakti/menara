import IORedis from "ioredis";
import { z } from "zod";
import { chatEventsLost } from "./lost-events";
import type { ChatEvent } from "./types";

/**
 * The Valkey pub/sub channel of team chat's live events. A message names the
 * people it is for, so the hub (lib/notifications/hub) can pass the event,
 * and only the event, to their open tabs. Without an event it says that their
 * bell changed, and whether only in direct conversations.
 */
export const CHAT_CHANNEL = "chat";

const eventMessageSchema = z.object({
  userIds: z.array(z.string()),
  event: z.object({
    conversationId: z.string(),
    rootId: z.string().nullable(),
    messageId: z.string().nullable(),
    change: z.enum(["created", "message", "removed", "read", "muted"]),
    affectsUnread: z.boolean(),
    direct: z.literal(true).optional(),
  }) satisfies z.ZodType<ChatEvent>,
});
const bellMessageSchema = z.object({
  userIds: z.array(z.string()),
  event: z.null(),
  // Not known counts as direct, which fewer may hear of.
  direct: z.boolean().catch(true),
});
const busMessageSchema = z.union([eventMessageSchema, bellMessageSchema]);
export type ChatBusMessage = z.infer<typeof busMessageSchema>;

export function chatBusMessage(userIds: string[], event: ChatEvent): string {
  return JSON.stringify({ userIds, event } satisfies ChatBusMessage);
}

/** What chat has in somebody's bell changed; `direct`: only direct rows. */
export type BellChange = { direct: boolean };

export function bellBusMessage(
  userIds: string[],
  { direct }: BellChange
): string {
  const message: ChatBusMessage = { userIds, event: null, direct };
  return JSON.stringify(message);
}

/** The message, or null when it is malformed; unknown fields are dropped. */
export function parseChatBusMessage(raw: string): ChatBusMessage | null {
  try {
    return busMessageSchema.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}

/** The part of an ioredis client the publisher uses. */
type PublishConnection = {
  publish(channel: string, message: string): Promise<unknown>;
};

/**
 * Announces events over one connection, opened on first use. `onLost` is told
 * of every event Valkey did not take.
 */
export function createChatPublisher(
  connect: () => PublishConnection,
  onLost: () => void = () => {}
) {
  let connection: PublishConnection | undefined;
  let outageLogged = false;

  return async (
    userIds: string[],
    change: ChatEvent | BellChange
  ): Promise<void> => {
    if (userIds.length === 0) return;
    const message =
      "conversationId" in change
        ? chatBusMessage(userIds, change)
        : bellBusMessage(userIds, change);
    try {
      connection ??= connect();
      await connection.publish(CHAT_CHANNEL, message);
      outageLogged = false;
    } catch (error) {
      onLost();
      if (outageLogged) return;
      outageLogged = true;
      console.error(
        "Chat events unavailable, open tabs are told to read again:",
        error instanceof Error ? error.message : error
      );
    }
  };
}

// For one event, connecting included. Short, unlike the bell's publisher, which
// waits for Valkey as long as it takes: a chat event is worth nothing late,
// and the tabs of one that is lost are told to read again.
const COMMAND_TIMEOUT_MS = 1_000;

const publish = createChatPublisher(() => {
  const url = process.env.REDIS_URL;
  if (!url) throw new Error("REDIS_URL is not set");
  // Not lib/queue's connection, which keeps every command until Valkey is
  // back. This one drops them when the connection fails. A Valkey that hangs
  // may still deliver late what was already sent to it: ids only, and what
  // they stand for is read through the API.
  const client = new IORedis(url, {
    commandTimeout: COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
  });
  // An outage is reported by the publish it fails; without a listener ioredis
  // prints every reconnect attempt.
  client.on("error", () => {});
  return client;
}, chatEventsLost);

/**
 * Tells these people's open tabs about the change. Best effort: it never
 * rejects, and gives up after about a second.
 */
export const publishChatEvent = (
  userIds: string[],
  event: ChatEvent
): Promise<void> => publish(userIds, event);

/** publishChatEvent for a change of what chat has in these people's bells. */
export const publishBellChange = (
  userIds: string[],
  change: BellChange
): Promise<void> => publish(userIds, change);
