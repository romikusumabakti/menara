import { createECDH, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

// The device routes' checks that run before any SQL: the push-service
// allowlist and the key shapes, and the VAPID key the client is given. The
// database is a trap here: any access fails the test. The SQL itself is
// covered against Postgres in tests/notify-devices-scratch.test.ts.

const dbTouched = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/lib/db", () => ({
  db: new Proxy(
    {},
    {
      get() {
        dbTouched.count += 1;
        throw new Error("database must not be reached");
      },
    }
  ),
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => {
  const current = async () => ({ user: { id: "ua" }, session: {} });
  return { requireSession: current, getServerSession: current };
});
vi.mock("@/lib/push/vapid", () => ({
  getVapidKeys: async () => ({
    publicKey: "BPublicKeyForTests",
    privateKey: "private-never-leaves",
    subject: "https://app.example.net",
  }),
}));
vi.mock("@/lib/notifications/hub", () => ({
  notificationHub: { subscribe: () => () => {} },
}));

const { onError } = await import("@/server/errors");
const { notificationsRouter } = await import("@/server/routes/notifications");
const app = new Hono()
  .onError(onError)
  .route("/api/notifications", notificationsRouter);

function keys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
}

const post = (path: string, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("device routes", () => {
  it("give the client the VAPID public key and nothing else", async () => {
    const res = await app.request("/api/notifications/vapid-public-key");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ publicKey: "BPublicKeyForTests" });
  });

  it("refuse a non-push-service endpoint with pushEndpointInvalid before the database", async () => {
    for (const endpoint of [
      "https://192.0.2.10/push",
      "https://fcm.googleapis.com:8443/fcm/send/x",
      "https://user:pw@fcm.googleapis.com/fcm/send/x",
      "javascript:alert(1)",
    ]) {
      const res = await post("/api/notifications/subscriptions", {
        endpoint,
        keys: keys(),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "pushEndpointInvalid" });
    }
    expect(dbTouched.count).toBe(0);
  });

  it("refuse malformed keys and an over-long endpoint before the database", async () => {
    const good = keys();
    for (const body of [
      {
        endpoint: "https://fcm.googleapis.com/x",
        keys: { p256dh: good.p256dh },
      },
      {
        endpoint: "https://fcm.googleapis.com/x",
        keys: { ...good, p256dh: Buffer.alloc(65, 4).toString("base64url") },
      },
      {
        endpoint: `https://fcm.googleapis.com/${"a".repeat(3000)}`,
        keys: good,
      },
    ]) {
      const res = await post("/api/notifications/subscriptions", body);
      expect(res.status).toBe(400);
    }
    expect(dbTouched.count).toBe(0);
  });
});
