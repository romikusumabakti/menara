import { execFileSync, spawnSync } from "node:child_process";
import { createECDH, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Hono } from "hono";
import postgres from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as schema from "@/lib/db/schema";

// Notification preferences, this device's push subscription, the device test
// push and the stored UI language, through the real routes and SQL: every
// write is scoped to the session user. The push service is the mocked
// sendWebPush below (never a real endpoint); the VAPID keys are fixed.
//
//   NOTIFY_DEVICES_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/notify-devices-scratch.test.ts
const enabled = process.env.NOTIFY_DEVICES_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "notify_devices_scratch";

const session = vi.hoisted(() => ({
  user: { id: "", role: "engineer" },
  session: { id: "", impersonatedBy: null as string | null },
}));
const push = vi.hoisted(() => ({
  status: 201 as number,
  calls: [] as { endpoint: string; payload: string; opts: unknown }[],
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => {
  const current = async () => ({
    user: session.user,
    session: { ...session.session, signInMethod: "passkey" },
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
vi.mock("@/lib/push/send", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/push/send")>()),
  sendWebPush: async (
    sub: { endpoint: string },
    payload: string,
    opts: unknown
  ) => {
    push.calls.push({ endpoint: sub.endpoint, payload, opts });
    return { status: push.status };
  },
}));
vi.mock("@/lib/notifications/hub", () => ({
  notificationHub: { subscribe: () => () => {} },
}));

function psql(db: string, args: string[]) {
  return execFileSync(
    "podman",
    [
      "exec",
      CONTAINER,
      "psql",
      "-U",
      "postgres",
      "-d",
      db,
      "-q",
      "-v",
      "ON_ERROR_STOP=1",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
}

const u = (n: number) =>
  `00000000-0000-7000-8000-00000000d0${String(n).padStart(2, "0")}`;
const ALICE = u(1);
const BOB = u(2);
const sid = (n: number) =>
  `00000000-0000-7000-8000-00000000c0${String(n).padStart(2, "0")}`;
// Each user's signed-in session; ALICE_OLD is another (older) one of Alice's.
const SESSION_OF: Record<string, string> = { [ALICE]: sid(1), [BOB]: sid(2) };
const ALICE_OLD = sid(3);

const ENDPOINT_A = "https://fcm.googleapis.com/fcm/send/device-a";
const ENDPOINT_B = "https://updates.push.services.mozilla.com/wpush/v2/dev-b";

/** A Valkey stand-in for the rate limiter: INCR and EXPIRE in a MULTI. */
function fakeValkey() {
  const counts = new Map<string, number>();
  return {
    multi() {
      const ops: (() => [null, number])[] = [];
      const chain = {
        incrby(key: string, by: number) {
          ops.push(() => {
            const next = (counts.get(key) ?? 0) + by;
            counts.set(key, next);
            return [null, next];
          });
          return chain;
        },
        expire(_key: string, _seconds: number) {
          ops.push(() => [null, 1]);
          return chain;
        },
        exec: async () => ops.map((op) => op()),
      };
      return chain;
    },
  };
}

function keys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
}

describe.skipIf(!enabled)("notification devices on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let app: Hono;

  const as = (id: string, sessionId = SESSION_OF[id] ?? "") => {
    session.user = { id, role: "engineer" };
    session.session = { id: sessionId, impersonatedBy: null };
  };
  const call = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {}
  ) =>
    app.request(path, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const subs = () =>
    d
      .select()
      .from(schema.pushSubscriptions)
      .orderBy(schema.pushSubscriptions.endpoint);

  beforeAll(async () => {
    const password = encodeURIComponent(
      execFileSync("podman", [
        "exec",
        CONTAINER,
        "printenv",
        "POSTGRES_PASSWORD",
      ])
        .toString()
        .trim()
    );
    const url = `postgres://postgres:${password}@127.0.0.1:5432/${DB_NAME}`;
    psql("postgres", [
      "-c",
      `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`,
      "-c",
      `CREATE DATABASE ${DB_NAME}`,
    ]);
    const result = spawnSync("bun", ["scripts/cli.ts", "migrate"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: url,
      },
    });
    if (result.status !== 0)
      throw new Error(`migrate failed: ${result.stderr}`);
    previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    client = postgres(url, {
      max: 1,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
    d = drizzle({ client });
    for (const [id, name] of [
      [ALICE, "Alice"],
      [BOB, "Bob"],
    ] as const) {
      await d.insert(schema.users).values({
        id,
        name,
        email: `${name.toLowerCase()}@example.com`,
        role: "engineer",
      });
    }

    const { onError } = await import("@/server/errors");
    const { notificationsRouter } = await import(
      "@/server/routes/notifications"
    );
    const { profileRouter } = await import("@/server/routes/profile");
    app = new Hono()
      .onError(onError)
      .route("/api/notifications", notificationsRouter)
      .route("/api/profile", profileRouter);
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  beforeEach(async () => {
    await d.delete(schema.pushSubscriptions);
    await d.delete(schema.sessions);
    const tomorrow = new Date(Date.now() + 86_400_000);
    for (const [id, userId] of [
      [sid(1), ALICE],
      [sid(2), BOB],
      [ALICE_OLD, ALICE],
    ] as const) {
      await d.insert(schema.sessions).values({
        id,
        userId,
        token: `token-${id}`,
        expiresAt: tomorrow,
      });
    }
    const { setRateLimitConnectionForTests } = await import("@/lib/rate-limit");
    setRateLimitConnectionForTests(fakeValkey());
    await d.update(schema.users).set({ notificationPrefs: null, locale: null });
    push.calls = [];
    push.status = 201;
    as(ALICE);
  });

  describe("preferences", () => {
    it("start at the defaults and round-trip a change, for the caller only", async () => {
      const initial = await (
        await call("GET", "/api/notifications/preferences")
      ).json();
      expect(initial.push).toEqual({
        issue_assigned: true,
        issue_mention: true,
        issue_commented: true,
        run_failed: true,
        jira_push_failed: true,
        server_disk_low: true,
        run_succeeded: false,
        issue_status_changed: false,
        server_disk_recovered: false,
        approval_requested: true,
        environment_down: true,
        environment_recovered: true,
        chat_shared: true,
        chat_direct: true,
        chat_mention: true,
        chat_reply: true,
      });

      const put = await call("PUT", "/api/notifications/preferences", {
        push: { run_succeeded: true, issue_mention: false },
      });
      expect(put.status).toBe(200);
      // A second, partial save keeps the first one's other kind.
      await call("PUT", "/api/notifications/preferences", {
        push: { run_succeeded: false },
      });

      const after = await (
        await call("GET", "/api/notifications/preferences")
      ).json();
      expect(after.push.run_succeeded).toBe(false);
      expect(after.push.issue_mention).toBe(false);
      expect(after.push.issue_assigned).toBe(true);

      const [alice] = await d
        .select({ prefs: schema.users.notificationPrefs })
        .from(schema.users)
        .where(eq(schema.users.id, ALICE));
      expect(alice?.prefs).toEqual({
        run_succeeded: { push: false },
        issue_mention: { push: false },
      });
      const [bob] = await d
        .select({ prefs: schema.users.notificationPrefs })
        .from(schema.users)
        .where(eq(schema.users.id, BOB));
      expect(bob?.prefs).toBeNull();
    });

    it("refuse an unknown kind, a non-boolean and an empty change", async () => {
      for (const push of [{ nope: true }, { run_failed: "yes" }, {}]) {
        const res = await call("PUT", "/api/notifications/preferences", {
          push,
        });
        expect(res.status).toBe(400);
      }
      const [alice] = await d
        .select({ prefs: schema.users.notificationPrefs })
        .from(schema.users)
        .where(eq(schema.users.id, ALICE));
      expect(alice?.prefs).toBeNull();
    });
  });

  describe("subscriptions", () => {
    it("refuse an endpoint outside the push services before storing it", async () => {
      for (const endpoint of [
        "https://192.0.2.10/push",
        "http://fcm.googleapis.com/fcm/send/x",
        "https://example.com/fcm.googleapis.com",
      ]) {
        const res = await call("POST", "/api/notifications/subscriptions", {
          endpoint,
          keys: keys(),
        });
        expect(res.status).toBe(400);
        expect((await res.json()).code).toBe("pushEndpointInvalid");
      }
      expect(await subs()).toEqual([]);
    });

    it("refuse keys that are not a P-256 point and a 16-byte secret", async () => {
      const good = keys();
      for (const bad of [
        { ...good, p256dh: "short" },
        { ...good, auth: randomBytes(8).toString("base64url") },
        { ...good, p256dh: "!!!" },
      ]) {
        const res = await call("POST", "/api/notifications/subscriptions", {
          endpoint: ENDPOINT_A,
          keys: bad,
        });
        expect(res.status).toBe(400);
      }
      expect(await subs()).toEqual([]);
    });

    it("upsert by endpoint: the same device re-subscribing updates its row, a shared device moves to the new user", async () => {
      const first = keys();
      const res = await call(
        "POST",
        "/api/notifications/subscriptions",
        { endpoint: ENDPOINT_A, keys: first },
        { "user-agent": "Firefox/140" }
      );
      expect(res.status).toBe(200);
      let rows = await subs();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        userId: ALICE,
        endpoint: ENDPOINT_A,
        p256dh: first.p256dh,
        auth: first.auth,
        userAgent: "Firefox/140",
      });

      // Failures recorded earlier are forgotten on a fresh subscribe.
      await d
        .update(schema.pushSubscriptions)
        .set({ failureCount: 3, lastFailureAt: new Date() });
      const renewed = keys();
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: renewed,
      });
      rows = await subs();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        userId: ALICE,
        p256dh: renewed.p256dh,
        failureCount: 0,
        lastFailureAt: null,
      });

      expect(rows[0]?.sessionId).toBe(SESSION_OF[ALICE]);

      // Another account signed in on the same browser profile presents the
      // same subscription (same auth secret): the device moves to it.
      as(BOB);
      const moved = await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: renewed,
      });
      expect(moved.status).toBe(200);
      rows = await subs();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        userId: BOB,
        sessionId: SESSION_OF[BOB],
      });
    });

    it("refuse to take over another user's endpoint without its auth secret", async () => {
      const alices = keys();
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: alices,
      });
      as(BOB);
      const res = await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: keys(),
      });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("pushEndpointTaken");
      const rows = await subs();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        userId: ALICE,
        sessionId: SESSION_OF[ALICE],
        p256dh: alices.p256dh,
        auth: alices.auth,
      });
    });

    it("refresh on load never moves an endpoint to another account; only Enable does", async () => {
      // Alice enabled push on this browser; her session then expired (its
      // row stays until better-auth meets the cookie again).
      const shared = keys();
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: shared,
      });
      await d
        .update(schema.sessions)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(schema.sessions.id, SESSION_OF[ALICE] ?? ""));

      // Bob signs in on the same browser profile; the app load re-sends the
      // subscription the browser still holds (same auth secret).
      as(BOB);
      const refreshed = await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: shared,
        mode: "refresh",
      });
      expect(refreshed.status).toBe(409);
      expect((await refreshed.json()).code).toBe("pushEndpointTaken");
      let rows = await subs();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        userId: ALICE,
        sessionId: SESSION_OF[ALICE],
      });

      // Bob clicks Enable: the explicit choice moves the device to him.
      const enabled = await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: shared,
      });
      expect(enabled.status).toBe(200);
      rows = await subs();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        userId: BOB,
        sessionId: SESSION_OF[BOB],
      });
    });

    it("refresh on load updates the caller's own row and ties it to this session", async () => {
      as(ALICE, ALICE_OLD);
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: keys(),
      });
      as(ALICE);
      const fresh = keys();
      const res = await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: fresh,
        mode: "refresh",
      });
      expect(res.status).toBe(200);
      expect(await subs()).toHaveLength(1);
      expect((await subs())[0]).toMatchObject({
        userId: ALICE,
        sessionId: SESSION_OF[ALICE],
        auth: fresh.auth,
      });
    });

    it("let the owner re-subscribe from another of their sessions, with new keys", async () => {
      as(ALICE, ALICE_OLD);
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: keys(),
      });
      as(ALICE);
      const fresh = keys();
      const res = await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: fresh,
      });
      expect(res.status).toBe(200);
      expect((await subs())[0]).toMatchObject({
        userId: ALICE,
        sessionId: SESSION_OF[ALICE],
        auth: fresh.auth,
      });
    });

    it("refuse to subscribe an impersonation session", async () => {
      session.session.impersonatedBy = BOB;
      const res = await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: keys(),
      });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("pushImpersonation");
      expect(await subs()).toEqual([]);
    });

    it("refuse removal, the test push and the stored language while impersonating", async () => {
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: keys(),
      });
      session.session.impersonatedBy = BOB;
      const removed = await call("DELETE", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
      });
      expect(removed.status).toBe(403);
      expect((await removed.json()).code).toBe("pushImpersonation");
      const test = await call("POST", "/api/notifications/test", {
        endpoint: ENDPOINT_A,
      });
      expect(test.status).toBe(403);
      expect((await test.json()).code).toBe("pushImpersonation");
      const locale = await call("PUT", "/api/profile/locale", { locale: "id" });
      expect(locale.status).toBe(403);
      expect((await locale.json()).code).toBe("localeImpersonation");
      expect(push.calls).toEqual([]);
      expect((await subs()).map((r) => r.endpoint)).toEqual([ENDPOINT_A]);
      const [alice] = await d
        .select({ locale: schema.users.locale })
        .from(schema.users)
        .where(eq(schema.users.id, ALICE));
      expect(alice?.locale).toBeNull();
    });

    it("end with the session that registered them (sign-out, revoke)", async () => {
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: keys(),
      });
      as(BOB);
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_B,
        keys: keys(),
      });
      // better-auth's sign-out and every revoke delete the sessions row
      // (internalAdapter.deleteSession; no secondary storage here).
      await d
        .delete(schema.sessions)
        .where(eq(schema.sessions.id, SESSION_OF[ALICE] ?? ""));
      expect((await subs()).map((r) => r.endpoint)).toEqual([ENDPOINT_B]);
    });

    it("are not delivered once their session has expired", async () => {
      const { loadPushTarget, loadUserPushTarget } = await import(
        "@/lib/notifications/push-store"
      );
      as(ALICE, ALICE_OLD);
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: keys(),
      });
      as(ALICE);
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_B,
        keys: keys(),
      });
      // An expired session's row stays until better-auth meets its cookie
      // again (it deletes it lazily on that request).
      await d
        .update(schema.sessions)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(schema.sessions.id, ALICE_OLD));
      const [row] = await d
        .insert(schema.notifications)
        .values({ userId: ALICE, type: "issue_assigned", data: {} })
        .returning();
      const target = await loadPushTarget(row?.id ?? "");
      expect(target?.subscriptions.map((x) => x.endpoint)).toEqual([
        ENDPOINT_B,
      ]);
      const summary = await loadUserPushTarget(ALICE);
      expect(summary?.subscriptions.map((x) => x.endpoint)).toEqual([
        ENDPOINT_B,
      ]);
      await d.delete(schema.notifications);
    });

    it("delete only the caller's own endpoint", async () => {
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: keys(),
      });
      as(BOB);
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_B,
        keys: keys(),
      });

      // Bob cannot remove Alice's device; the answer does not tell him it exists.
      const denied = await call("DELETE", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
      });
      expect(denied.status).toBe(200);
      expect(await denied.json()).toEqual({ removed: false });
      expect((await subs()).map((s) => s.endpoint)).toEqual([
        ENDPOINT_A,
        ENDPOINT_B,
      ]);

      const own = await call("DELETE", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_B,
      });
      expect(await own.json()).toEqual({ removed: true });
      const rows = await subs();
      expect(rows.map((s) => [s.endpoint, s.userId])).toEqual([
        [ENDPOINT_A, ALICE],
      ]);
    });
  });

  describe("test push", () => {
    beforeEach(async () => {
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_A,
        keys: keys(),
      });
      as(BOB);
      await call("POST", "/api/notifications/subscriptions", {
        endpoint: ENDPOINT_B,
        keys: keys(),
      });
      push.calls = [];
    });

    it("goes only to the caller's own endpoint", async () => {
      // Bob names Alice's device: nothing is sent.
      const res = await call("POST", "/api/notifications/test", {
        endpoint: ENDPOINT_A,
      });
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe("pushSubscriptionNotFound");
      expect(push.calls).toEqual([]);

      const own = await call("POST", "/api/notifications/test", {
        endpoint: ENDPOINT_B,
      });
      expect(own.status).toBe(200);
      expect(push.calls.map((c) => c.endpoint)).toEqual([ENDPOINT_B]);
      const payload = JSON.parse(push.calls[0]?.payload ?? "{}");
      expect(payload).toMatchObject({
        title: "Test notification",
        href: "/account?tab=notifications",
      });
      expect(payload.body).toBeTruthy();
      // It is a device check: no inbox row.
      expect(await d.select().from(schema.notifications)).toEqual([]);
    });

    it("is limited to 5 a minute per user", async () => {
      for (let i = 0; i < 5; i++) {
        const ok = await call("POST", "/api/notifications/test", {
          endpoint: ENDPOINT_B,
        });
        expect(ok.status).toBe(200);
      }
      const limited = await call("POST", "/api/notifications/test", {
        endpoint: ENDPOINT_B,
      });
      expect(limited.status).toBe(429);
      const body = await limited.json();
      expect(body.code).toBe("pushTestRateLimited");
      expect(body.params.retryAfterSeconds).toBeGreaterThan(0);
      expect(push.calls).toHaveLength(5);
      // Another user has their own allowance.
      as(ALICE);
      const alice = await call("POST", "/api/notifications/test", {
        endpoint: ENDPOINT_A,
      });
      expect(alice.status).toBe(200);
    });

    it("drops a subscription the push service no longer knows", async () => {
      push.status = 410;
      const res = await call("POST", "/api/notifications/test", {
        endpoint: ENDPOINT_B,
      });
      expect(res.status).toBe(410);
      expect((await res.json()).code).toBe("pushSubscriptionGone");
      expect((await subs()).map((s) => s.endpoint)).toEqual([ENDPOINT_A]);
    });

    it("reports another refusal without deleting the subscription", async () => {
      push.status = 500;
      const res = await call("POST", "/api/notifications/test", {
        endpoint: ENDPOINT_B,
      });
      expect(res.status).toBe(502);
      const body = await res.json();
      expect(body.code).toBe("pushTestFailed");
      expect(body.params).toEqual({ status: 500 });
      expect(await subs()).toHaveLength(2);
    });
  });

  describe("locale", () => {
    it("stores the caller's UI language only", async () => {
      const res = await call("PUT", "/api/profile/locale", { locale: "id" });
      expect(res.status).toBe(200);
      const bad = await call("PUT", "/api/profile/locale", { locale: "fr" });
      expect(bad.status).toBe(400);
      const rows = await d
        .select({ id: schema.users.id, locale: schema.users.locale })
        .from(schema.users)
        .orderBy(schema.users.id);
      expect(rows).toEqual([
        { id: ALICE, locale: "id" },
        { id: BOB, locale: null },
      ]);
    });
  });
});
