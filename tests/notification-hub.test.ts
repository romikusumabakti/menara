import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { bellBusMessage } from "@/lib/chat/bus";
import { createLostEvents } from "@/lib/chat/lost-events";
import { createNotificationHub } from "@/lib/notifications/hub";

// A stand-in for the one ioredis subscriber connection.
function fakeConnection() {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    subscribe: vi.fn(async () => 1),
    unsubscribe: vi.fn(async () => 1),
    quit: vi.fn(async () => "OK"),
    deliver(message: unknown) {
      emitter.emit(
        "message",
        "notifications",
        typeof message === "string" ? message : JSON.stringify(message)
      );
    },
  });
}

describe("notification hub", () => {
  it("shares one subscriber across listeners and fans out by user", () => {
    const conn = fakeConnection();
    const connect = vi.fn(() => conn as never);
    const hub = createNotificationHub(connect);
    const a1 = vi.fn();
    const a2 = vi.fn();
    const b = vi.fn();
    hub.subscribe("ua", a1);
    hub.subscribe("ua", a2);
    hub.subscribe("ub", b);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(conn.subscribe).toHaveBeenCalledTimes(1);
    expect(conn.subscribe).toHaveBeenCalledWith("notifications", "chat");

    conn.deliver({ userId: "ua", id: "n1" });
    expect(a1).toHaveBeenCalledTimes(1);
    expect(a2).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
  });

  it("passes on a bell change from chat, to all it names", () => {
    const conn = fakeConnection();
    const hub = createNotificationHub(() => conn as never);
    const a = vi.fn();
    const b = vi.fn();
    hub.subscribe("ua", a);
    hub.subscribe("ub", b);
    conn.emit(
      "message",
      "chat",
      bellBusMessage(["ua", "uc"], { direct: false })
    );
    expect(a.mock.calls).toEqual([[{ type: "notification" }]]);
    expect(b).not.toHaveBeenCalled();
  });

  it("says of a bell change that it is direct, also when that is not known", () => {
    const conn = fakeConnection();
    const hub = createNotificationHub(() => conn as never);
    const a = vi.fn();
    hub.subscribe("ua", a);
    conn.emit("message", "chat", bellBusMessage(["ua"], { direct: true }));
    for (const direct of [{}, { direct: null }, { direct: "no" }]) {
      const message = { userIds: ["ua"], event: null, ...direct };
      conn.emit("message", "chat", JSON.stringify(message));
    }
    expect(a.mock.calls).toEqual(
      Array.from({ length: 4 }, () => [{ type: "notification", direct: true }])
    );
  });

  it("ignores malformed messages", () => {
    const conn = fakeConnection();
    const hub = createNotificationHub(() => conn as never);
    const cb = vi.fn();
    hub.subscribe("ua", cb);
    conn.deliver("not json");
    conn.deliver({ nothing: true });
    expect(cb).not.toHaveBeenCalled();
  });

  it("stops delivering after unsubscribe and closes with the last listener", () => {
    const conn = fakeConnection();
    const hub = createNotificationHub(() => conn as never);
    const cb = vi.fn();
    const off1 = hub.subscribe("ua", cb);
    const off2 = hub.subscribe("ua", vi.fn());
    off1();
    off1();
    conn.deliver({ userId: "ua", id: "n1" });
    expect(cb).not.toHaveBeenCalled();
    expect(conn.quit).not.toHaveBeenCalled();
    off2();
    expect(conn.quit).toHaveBeenCalledTimes(1);
  });

  it("opens a fresh connection for a listener after everyone left", () => {
    const connect = vi.fn(() => fakeConnection() as never);
    const hub = createNotificationHub(connect);
    hub.subscribe("ua", vi.fn())();
    hub.subscribe("ua", vi.fn());
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("one throwing listener does not starve the others", () => {
    const conn = fakeConnection();
    const hub = createNotificationHub(() => conn as never);
    const ok = vi.fn();
    hub.subscribe("ua", () => {
      throw new Error("boom");
    });
    hub.subscribe("ua", ok);
    conn.deliver({ userId: "ua", id: "n1" });
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it("says that events were lost once it is back from an outage", async () => {
    const conn = fakeConnection();
    const lost = vi.fn();
    const hub = createNotificationHub(() => conn as never, lost);
    hub.subscribe("ua", vi.fn());
    conn.emit("ready");
    await Promise.resolve();
    expect(lost).not.toHaveBeenCalled();

    conn.emit("close");
    conn.emit("close");
    // Not before events come in again: one in between would be lost.
    const subscribed = Promise.withResolvers<number>();
    conn.subscribe.mockReturnValueOnce(subscribed.promise);
    conn.emit("ready");
    await Promise.resolve();
    expect(lost).not.toHaveBeenCalled();
    subscribed.resolve(2);
    await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1));
  });

  it("has the tabs read at most once per gap, and after every reconnect", async () => {
    vi.useFakeTimers();
    try {
      const conn = fakeConnection();
      const events = createLostEvents();
      const hub = createNotificationHub(() => conn as never, events.lost);
      events.onLost(hub.resync);
      const at: number[] = [];
      const start = Date.now();
      hub.subscribe("ua", () => at.push(Date.now() - start));
      const reconnect = async () => {
        conn.emit("close");
        conn.emit("ready");
        await vi.advanceTimersByTimeAsync(0);
      };
      await reconnect();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(at).toHaveLength(1);
      // A connection that drops again and again.
      for (let i = 0; i < 4; i++) {
        await reconnect();
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(at).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      // What was lost at the last of them is read as well.
      expect(at).toHaveLength(2);
      expect((at[1] ?? 0) - (at[0] ?? 0)).toBeGreaterThanOrEqual(30_000);
      expect(at[1]).toBeGreaterThan(8_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes on that chat events were lost", () => {
    const hub = createNotificationHub(() => fakeConnection() as never);
    const a = vi.fn();
    hub.subscribe("ua", a);
    hub.resync();
    expect(a.mock.calls).toEqual([[{ type: "resync" }]]);
  });
});
