import type IORedis from "ioredis";
import { CHAT_CHANNEL, parseChatBusMessage } from "@/lib/chat/bus";
import { chatEventsLost, onChatEventsLost } from "@/lib/chat/lost-events";
import type { ChatEvent } from "@/lib/chat/types";
import { createRedisConnection } from "@/lib/queue";
import { NOTIFICATIONS_CHANNEL } from "./bus";

/**
 * The bell only hears that something changed; chat hears what, by id.
 * `direct`: it is only about direct conversations, which an administrator
 * acting as the person knows nothing of. `resync`: chat events were lost,
 * whose is not known.
 */
export type HubEvent =
  | { type: "notification"; direct?: true }
  | { type: "chat"; event: ChatEvent }
  | { type: "resync" };
type Listener = (event: HubEvent) => void;

/**
 * Fans the notification and chat buses out to open streams in memory, by
 * user. One Valkey subscriber connection serves every SSE client of the
 * process, not one connection per browser tab: it opens with the first
 * listener and closes with the last.
 *
 * For the bell, a listener is only told that "something changed" for its
 * user. The bus carries one message per recipient per row, so a bulk change
 * can fire many times; readers refetch rather than count messages.
 *
 * `onMissed` is called once the connection is back from an outage: what was
 * announced meanwhile reached nobody.
 */
export function createNotificationHub(
  connect: () => IORedis,
  onMissed: () => void = chatEventsLost
) {
  const byUser = new Map<string, Set<Listener>>();
  let connection: IORedis | undefined;

  function onMessage(channel: string, raw: string) {
    if (channel === CHAT_CHANNEL) {
      const message = parseChatBusMessage(raw);
      if (!message) return;
      const event: HubEvent = message.event
        ? { type: "chat", event: message.event }
        : { type: "notification", ...(message.direct && { direct: true }) };
      for (const userId of message.userIds) tell(userId, event);
      return;
    }
    let userId: unknown;
    try {
      userId = (JSON.parse(raw) as { userId?: unknown } | null)?.userId;
    } catch {
      return;
    }
    if (typeof userId === "string") tell(userId, { type: "notification" });
  }

  function tell(userId: string, event: HubEvent) {
    // Copy: a listener may unsubscribe while it runs.
    for (const listener of [...(byUser.get(userId) ?? [])]) {
      try {
        listener(event);
      } catch (err) {
        console.error("notification listener failed:", err);
      }
    }
  }

  /** Has every open tab read chat again. */
  function resync() {
    for (const userId of [...byUser.keys()]) tell(userId, { type: "resync" });
  }

  function open() {
    const conn = connect();
    connection = conn;
    conn.on("message", onMessage);
    // What was announced while the connection was down is gone.
    let wasDown = false;
    conn.on("close", () => {
      wasDown = true;
    });
    conn.on("ready", () => {
      if (!wasDown || connection !== conn) return;
      wasDown = false;
      // ioredis has just asked to re-subscribe on its own. Asked once more,
      // the answer says that events come in again: read earlier, a tab could
      // still miss one.
      conn.subscribe(NOTIFICATIONS_CHANNEL, CHAT_CHANNEL).then(
        () => {
          if (connection === conn) onMissed();
        },
        // Down again: the next time it is back.
        () => {}
      );
    });
    // A failure here only needs logging: clients also catch up through their
    // own reconnect.
    conn
      .subscribe(NOTIFICATIONS_CHANNEL, CHAT_CHANNEL)
      .catch((err: unknown) => {
        console.error("notification subscribe failed:", err);
      });
  }

  function close() {
    const conn = connection;
    connection = undefined;
    if (!conn) return;
    conn.removeAllListeners("message");
    void Promise.resolve(conn.quit()).catch(() => {});
  }

  return {
    resync,
    /** Call `listener` whenever a bus announces something for `userId`. */
    subscribe(userId: string, listener: Listener): () => void {
      let set = byUser.get(userId);
      if (!set) {
        set = new Set();
        byUser.set(userId, set);
      }
      set.add(listener);
      if (!connection) open();

      return () => {
        const current = byUser.get(userId);
        if (!current?.delete(listener)) return;
        if (current.size === 0) byUser.delete(userId);
        if (byUser.size === 0) close();
      };
    },
  };
}

/** The process-wide hub the notification stream uses. */
export const notificationHub = createNotificationHub(() =>
  createRedisConnection()
);
onChatEventsLost(notificationHub.resync);
