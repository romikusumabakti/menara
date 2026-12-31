import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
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
});
