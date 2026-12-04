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
const impersonation = vi.hoisted(() => ({ by: null as string | null }));
vi.mock("@/lib/auth-session", () => {
  const current = async () => ({
    user: { id: "ua" },
    session: { impersonatedBy: impersonation.by },
  });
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
const { profileRouter } = await import("@/server/routes/profile");
const app = new Hono()
  .onError(onError)
  .route("/api/notifications", notificationsRouter)
  .route("/api/profile", profileRouter);

function keys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
}

const post = (path: string, body: unknown, method = "POST") =>
  app.request(path, {
    method,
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

  it("refuse the test push, removing a subscription and the stored language while impersonating", async () => {
    // An admin acting as the user must not reach the user's devices, delete
    // them, or write the admin's UI language into the user's pushes.
    impersonation.by = "admin-id";
    try {
      for (const [method, path, body] of [
        [
          "POST",
          "/api/notifications/test",
          { endpoint: "https://fcm.googleapis.com/fcm/send/x" },
        ],
        [
          "DELETE",
          "/api/notifications/subscriptions",
          { endpoint: "https://fcm.googleapis.com/fcm/send/x" },
        ],
      ] as const) {
        const res = await post(path, body, method);
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ code: "pushImpersonation" });
      }
      const locale = await post("/api/profile/locale", { locale: "id" }, "PUT");
      expect(locale.status).toBe(403);
      expect(await locale.json()).toMatchObject({
        code: "localeImpersonation",
      });
      expect(dbTouched.count).toBe(0);
    } finally {
      impersonation.by = null;
    }
  });
});
