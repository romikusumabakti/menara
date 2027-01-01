import { execFileSync, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import * as schema from "@/lib/db/schema";

// An impersonation session belongs to the impersonated person but is held by
// the administrator: it must end with the administrator's own access. Driven
// through the real better-auth handler and the real services on a real
// Postgres: the local menara-postgres container, a scratch database migrated
// with `menara migrate` and dropped afterwards.
//
//   IMPERSONATION_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/impersonation-sessions-scratch.test.ts
const enabled = process.env.IMPERSONATION_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "impersonation_sessions_scratch";
const BASE = "http://localhost:3000";
const AUTH_SECRET = "scratch-only-secret-0123456789abcdef";

function psql(sql: string) {
  execFileSync(
    "podman",
    [
      "exec",
      CONTAINER,
      "psql",
      "-U",
      "postgres",
      "-q",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      sql,
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
}

describe.skipIf(!enabled)("impersonation sessions", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previous: Record<string, string | undefined> = {};
  let auth: typeof import("@/lib/auth").auth;
  let access: typeof import("@/server/services/access");
  let people: typeof import("@/server/services/users");
  let cookieName = "";
  let owner: Awaited<ReturnType<typeof person>>;
  let scope: AccessScope;

  /** A user with a signed-in session (better-call's signed cookie format). */
  async function person(role: string) {
    const id = Bun.randomUUIDv7();
    const name = `Person ${id.slice(-12)}`;
    await d
      .insert(schema.users)
      .values({ id, name, email: `${id}@example.com`, role });
    const token = randomBytes(24).toString("hex");
    await d.insert(schema.sessions).values({
      id: Bun.randomUUIDv7(),
      userId: id,
      token,
      signInMethod: "passkey",
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    const signature = createHmac("sha256", AUTH_SECRET)
      .update(token)
      .digest("base64");
    return {
      id,
      cookie: `${cookieName}=${encodeURIComponent(`${token}.${signature}`)}`,
    };
  }

  async function call(path: string, cookie: string, body?: unknown) {
    const response = await auth.handler(
      new Request(`${BASE}/api/auth${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", origin: BASE, cookie },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      })
    );
    return { status: response.status, response };
  }

  async function post(path: string, cookie: string, body: unknown = {}) {
    const { status, response } = await call(path, cookie, body);
    expect(status, `${path}: ${await response.clone().text()}`).toBe(200);
    return response;
  }

  /** An administrator who is impersonating somebody, and both cookies. */
  async function impersonation(targetRole = "staff") {
    const admin = await person("admin");
    const target = await person(targetRole);
    const response = await post("/admin/impersonate-user", admin.cookie, {
      userId: target.id,
    });
    const cookie = response.headers
      .getSetCookie()
      .map((c) => c.split(";")[0] ?? "")
      .filter((c) => !c.endsWith("="))
      .join("; ");
    expect(await userOf(cookie)).toBe(target.id);
    return { admin, target, cookie };
  }

  /** Whom the server takes the cookie's holder for; null = signed out. */
  async function userOf(cookie: string): Promise<string | null> {
    const session = await auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    // better-auth's own endpoints resolve the session on another path.
    const { status } = await call("/list-sessions", cookie);
    expect(status).toBe(session ? 200 : 401);
    return session?.user.id ?? null;
  }

  const sessionsOf = (userId: string) =>
    d.select().from(schema.sessions).where(eq(schema.sessions.userId, userId));

  const setUser = (
    id: string,
    values: Partial<typeof schema.users.$inferInsert>
  ) => d.update(schema.users).set(values).where(eq(schema.users.id, id));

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
    psql(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    psql(`CREATE DATABASE ${DB_NAME}`);
    const migrated = spawnSync("bun", ["scripts/cli.ts", "migrate"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: url,
      },
    });
    if (migrated.status !== 0)
      throw new Error(`migrate failed: ${migrated.stderr}`);
    previous = {
      DATABASE_URL: process.env.DATABASE_URL,
      BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    };
    process.env.DATABASE_URL = url;
    process.env.BETTER_AUTH_URL = BASE;
    process.env.BETTER_AUTH_SECRET = AUTH_SECRET;
    client = postgres(url, { max: 1, onnotice: () => {} });
    d = drizzle({ client });
    ({ auth } = await import("@/lib/auth"));
    access = await import("@/server/services/access");
    people = await import("@/server/services/users");
    cookieName = (await auth.$context).authCookies.sessionToken.name;
    owner = await person("admin");
    scope = {
      userId: owner.id,
      orgRole: "admin",
      projectRoles: {},
      seesAllProjects: true,
      strongSignIn: true,
    };
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    psql(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  });

  describe("ends with the administrator's access", () => {
    it("when they are offboarded", async () => {
      const { admin, target, cookie } = await impersonation();
      expect((await access.offboardUserFor(scope, admin.id)).ok).toBe(true);
      expect(await userOf(cookie)).toBeNull();
      // Only the impersonation is gone, not the person's own session.
      expect(await sessionsOf(target.id)).toHaveLength(1);
      expect(await userOf(target.cookie)).toBe(target.id);
    });

    it("when they are banned through the admin plugin", async () => {
      const { admin, target, cookie } = await impersonation();
      await post("/admin/ban-user", owner.cookie, { userId: admin.id });
      expect(await userOf(cookie)).toBeNull();
      expect(await sessionsOf(target.id)).toHaveLength(1);
    });

    it("when their account is deleted", async () => {
      const { admin, target, cookie } = await impersonation();
      expect((await people.deleteUserFor(scope, admin.id)).ok).toBe(true);
      expect(await userOf(cookie)).toBeNull();
      expect(await sessionsOf(target.id)).toHaveLength(1);
    });

    it("when their account is deleted in bulk", async () => {
      const { admin, target, cookie } = await impersonation();
      const result = await people.bulkDeleteUsersFor(scope, [admin.id]);
      expect(result).toMatchObject({ ok: true, deleted: 1 });
      expect(await userOf(cookie)).toBeNull();
      expect(await sessionsOf(target.id)).toHaveLength(1);
    });

    it("when their role changes to one that may not impersonate", async () => {
      const { admin, target, cookie } = await impersonation();
      const input = { userId: admin.id, role: "engineer" };
      expect((await people.updateUserRoleFor(scope, input)).ok).toBe(true);
      expect(await userOf(cookie)).toBeNull();
      expect(await sessionsOf(target.id)).toHaveLength(1);
    });

    it("when the admin plugin changes their role", async () => {
      const { admin, target, cookie } = await impersonation();
      const input = { userId: admin.id, role: "engineer" };
      await post("/admin/set-role", owner.cookie, input);
      expect(await userOf(cookie)).toBeNull();
      expect(await sessionsOf(target.id)).toHaveLength(1);
    });

    it("when their two-factor is reset", async () => {
      const { admin, target, cookie } = await impersonation();
      await setUser(admin.id, { twoFactorEnabled: true });
      const { resetTwoFactor } = people;
      const { contextStorage } = await import("hono/context-storage");
      const { Hono } = await import("hono");
      const app = new Hono().use(contextStorage()).post("/", async (c) => {
        await resetTwoFactor(admin.id);
        return c.text("ok");
      });
      const response = await app.request("/", {
        method: "POST",
        headers: { cookie: owner.cookie },
      });
      expect(response.status).toBe(200);
      expect(await userOf(cookie)).toBeNull();
      expect(await sessionsOf(target.id)).toHaveLength(1);
    });

    it.each(["/revoke-sessions", "/revoke-other-sessions"])(
      "when they end their sessions with %s",
      async (path) => {
        const { admin, target, cookie } = await impersonation();
        await post(path, admin.cookie);
        expect(await userOf(cookie)).toBeNull();
        expect(await sessionsOf(target.id)).toHaveLength(1);
      }
    );

    it("when another administrator ends their sessions", async () => {
      const { admin, target, cookie } = await impersonation();
      const body = { userId: admin.id };
      await post("/admin/revoke-user-sessions", owner.cookie, body);
      expect(await userOf(cookie)).toBeNull();
      expect(await sessionsOf(target.id)).toHaveLength(1);
    });
  });

  // The rows are left in place: the lookup itself has to refuse them.
  describe("is absent at the lookup", () => {
    it("while the administrator is banned, and not once the ban expired", async () => {
      const { admin, target, cookie } = await impersonation();
      await setUser(admin.id, { banned: true });
      expect(await userOf(cookie)).toBeNull();
      const banExpires = new Date(Date.now() + 60_000);
      await setUser(admin.id, { banExpires });
      expect(await userOf(cookie)).toBeNull();
      await setUser(admin.id, { banExpires: new Date(Date.now() - 60_000) });
      expect(await userOf(cookie)).toBe(target.id);
    });

    it("while the impersonated person is banned", async () => {
      const { target, cookie } = await impersonation();
      await setUser(target.id, { banned: true });
      expect(await userOf(cookie)).toBeNull();
      expect(await userOf(target.cookie)).toBeNull();
      await setUser(target.id, { banExpires: new Date(Date.now() - 60_000) });
      expect(await userOf(cookie)).toBe(target.id);
      expect(await userOf(target.cookie)).toBe(target.id);
    });

    it("while the administrator's role may not impersonate", async () => {
      const { admin, cookie } = await impersonation();
      await setUser(admin.id, { role: "infra" });
      expect(await userOf(cookie)).toBeNull();
    });

    it("once the administrator's row is gone", async () => {
      // A delete outside the services: the foreign key clears
      // impersonated_by, which must not leave an ordinary session behind.
      const { admin, target, cookie } = await impersonation();
      await d.delete(schema.users).where(eq(schema.users.id, admin.id));
      const rows = await sessionsOf(target.id);
      expect(rows.map((s) => s.impersonatedBy)).toEqual([null, null]);
      expect(await userOf(cookie)).toBeNull();
      expect(await userOf(target.cookie)).toBe(target.id);
    });
  });

  it("still returns the administrator to their own session", async () => {
    const { admin, cookie } = await impersonation("admin");
    await post("/admin/stop-impersonating", cookie);
    expect(await userOf(admin.cookie)).toBe(admin.id);
    expect(await userOf(cookie)).toBeNull();
  });
});
