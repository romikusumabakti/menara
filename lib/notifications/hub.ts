import type IORedis from "ioredis";
import { createRedisConnection } from "@/lib/queue";
import { NOTIFICATIONS_CHANNEL } from "./bus";

type Listener = () => void;

/**
 * Fans the notification bus out to open streams in memory, by user. One
 * Valkey subscriber connection serves every SSE client of the process, not
 * one connection per browser tab: it opens with the first listener and
 * closes with the last.
 *
 * A listener is only told that "something changed" for its user. The bus
 * carries one message per recipient per row, so a bulk change can fire many
 * times; readers refetch rather than count messages.
 */
export function createNotificationHub(connect: () => IORedis) {
  const byUser = new Map<string, Set<Listener>>();
  let connection: IORedis | undefined;

  function onMessage(_channel: string, raw: string) {
    let userId: unknown;
    try {
      userId = (JSON.parse(raw) as { userId?: unknown } | null)?.userId;
    } catch {
      return;
    }
    if (typeof userId !== "string") return;
    // Copy: a listener may unsubscribe while it runs.
    for (const listener of [...(byUser.get(userId) ?? [])]) {
      try {
        listener();
      } catch (err) {
        console.error("notification listener failed:", err);
      }
    }
  }

  function open() {
    const conn = connect();
    connection = conn;
    conn.on("message", onMessage);
    // ioredis re-subscribes on its own after a reconnect; clients catch up
    // through their own reconnect, so a failure here only needs logging.
    conn.subscribe(NOTIFICATIONS_CHANNEL).catch((err: unknown) => {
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
    /** Call `listener` whenever the bus announces a row for `userId`. */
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
