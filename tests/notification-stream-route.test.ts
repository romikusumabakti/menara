import { describe, expect, it, vi } from "vitest";
import type { HubEvent } from "@/lib/notifications/hub";

type Listener = (event: HubEvent) => void;
const listeners = new Map<string, Set<Listener>>();
vi.mock("@/lib/notifications/hub", () => ({
  notificationHub: {
    subscribe: (userId: string, cb: Listener) => {
      const set = listeners.get(userId) ?? new Set();
      set.add(cb);
      listeners.set(userId, set);
      return () => set.delete(cb);
    },
  },
}));
let impersonatedBy: string | null = null;
vi.mock("@/lib/auth-session", () => ({
  requireSession: async () => ({
    user: { id: "ua" },
    session: { impersonatedBy },
  }),
}));
vi.mock("@/server/services/notifications", () => ({}));

const { notificationsRouter } = await import("@/server/routes/notifications");

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  needle: string
) {
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes(needle)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  return text;
}

describe("GET /stream", () => {
  it("is an event stream that delivers only the session user's events", async () => {
    const res = await notificationsRouter.request("/stream");
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-transform");
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await readUntil(reader, ": connected");

    expect(listeners.get("ua")?.size).toBe(1);
    expect(listeners.get("ub")).toBeUndefined();
    for (const cb of listeners.get("ua") ?? []) {
      cb({ type: "notification" });
    }
    const text = await readUntil(reader, "event: notification");
    expect(text).toContain("event: notification");
    for (const cb of listeners.get("ua") ?? []) cb({ type: "resync" });
    // The bell reads again too: what was lost may have been about it.
    expect(await readUntil(reader, "event: notification\ndata: {}\n\n")).toBe(
      "event: resync\ndata: {}\n\nevent: notification\ndata: {}\n\n"
    );

    await reader.cancel();
    await vi.waitFor(() => expect(listeners.get("ua")?.size).toBe(0));
  });

  it.each([
    ["their own session", null, 2],
    ["an administrator acting as them", "ux", 1],
  ])(
    "passes a direct conversation's bell change to %s",
    async (_who, by, n) => {
      impersonatedBy = by;
      const res = await notificationsRouter.request("/stream");
      impersonatedBy = null;
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      await readUntil(reader, ": connected");
      for (const cb of listeners.get("ua") ?? []) {
        cb({ type: "notification", direct: true });
        cb({ type: "notification" });
        cb({ type: "resync" });
      }
      const text = await readUntil(reader, "event: resync");
      const before = text.slice(0, text.indexOf("event: resync"));
      expect(before.match(/event: notification\ndata: {}\n/g)).toHaveLength(n);
      await reader.cancel();
    }
  );
});
