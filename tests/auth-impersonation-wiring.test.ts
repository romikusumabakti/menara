import { createHmac, randomBytes } from "node:crypto";
import { memoryAdapter } from "better-auth/adapters/memory";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

// That lib/auth really uses the impersonation rules: its own configuration,
// hooks and guarded adapter, with better-auth's memory adapter in place of
// Drizzle. The rules on a real Postgres, in every case:
// impersonation-sessions-scratch.test.ts (opt-in, not run by CI).

const SECRET = "test-only-secret-0123456789abcdef";
const BASE = "http://localhost:3000";

type Row = Record<string, unknown>;
const memory = vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET = "test-only-secret-0123456789abcdef";
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  return {
    user: [] as Record<string, unknown>[],
    session: [] as Record<string, unknown>[],
    account: [] as Record<string, unknown>[],
    verification: [] as Record<string, unknown>[],
    passkey: [] as Record<string, unknown>[],
    twoFactor: [] as Record<string, unknown>[],
    // Read by the OAuth provider at start and when a session ends.
    oauthResource: [] as Record<string, unknown>[],
    oauthAccessToken: [] as Record<string, unknown>[],
    oauthRefreshToken: [] as Record<string, unknown>[],
  };
});

vi.mock("better-auth/adapters/drizzle", () => ({
  drizzleAdapter: () => memoryAdapter(memory),
}));
// The one direct write of the hooks: endImpersonationsBy. It deletes the same
// rows here, as long as its condition is the one on impersonated_by.
vi.mock("@/lib/db", () => ({
  db: {
    delete: () => ({
      where: async (condition: SQL) => {
        const { sql, params } = new PgDialect().sqlToQuery(condition);
        expect(sql).toBe('"sessions"."impersonated_by" = $1');
        memory.session = memory.session.filter(
          (row) => row.impersonatedBy !== params[0]
        );
      },
    }),
  },
}));
vi.mock("@/lib/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/activity-names", () => ({ userNameOf: async () => null }));

const { auth } = await import("@/lib/auth");
const cookieName = (await auth.$context).authCookies.sessionToken.name;

const HOUR = 60 * 60 * 1000;

function person(role: string) {
  const id = Bun.randomUUIDv7();
  const now = new Date();
  const user: Row = {
    id,
    name: id,
    email: `${id}@example.com`,
    emailVerified: true,
    role,
    banned: false,
    banExpires: null,
    createdAt: now,
    updatedAt: now,
  };
  memory.user.push(user);
  return { id, user, ...signIn(id) };
}

/** A strong session of the user, with its signed cookie. */
function signIn(userId: string) {
  const token = randomBytes(24).toString("hex");
  const now = new Date();
  memory.session.push({
    id: Bun.randomUUIDv7(),
    userId,
    token,
    signInMethod: "passkey",
    impersonatedBy: null,
    expiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
    createdAt: now,
    updatedAt: now,
  });
  const signature = createHmac("sha256", SECRET).update(token).digest("base64");
  return {
    token,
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
  const text = await response.text();
  return {
    response,
    status: response.status,
    body: JSON.parse(text || "null"),
  };
}

/** An administrator impersonating somebody; `cookie` is the session's alone. */
async function impersonation() {
  const admin = person("admin");
  const target = person("staff");
  const { status, response } = await call(
    "/admin/impersonate-user",
    admin.cookie,
    { userId: target.id }
  );
  expect(status).toBe(200);
  const cookie =
    response.headers
      .getSetCookie()
      .map((c) => c.split(";")[0] ?? "")
      .find((c) => c.startsWith(`${cookieName}=`) && !c.endsWith("=")) ?? "";
  expect(await userOf(cookie)).toBe(target.id);
  return { admin, target, cookie };
}

const userOf = async (cookie: string): Promise<string | null> =>
  (await call("/get-session", cookie)).body?.user.id ?? null;

const heldBy = (id: string) =>
  memory.session.filter((row) => row.impersonatedBy === id);

beforeEach(() => {
  for (const rows of Object.values(memory)) rows.length = 0;
});

describe("lib/auth in an impersonation session", () => {
  it("refuses an endpoint the allow-list does not open", async () => {
    const { target, cookie } = await impersonation();
    for (const path of [
      "/list-sessions",
      "/passkey/generate-register-options",
    ]) {
      expect(await call(path, cookie), path).toMatchObject({
        status: 403,
        body: { code: "credentialImpersonation" },
      });
      expect((await call(path, target.cookie)).status, path).toBe(200);
    }
  });

  it("names the person's passkeys to themselves only", async () => {
    const { admin, target, cookie } = await impersonation();
    memory.passkey.push({
      id: Bun.randomUUIDv7(),
      userId: target.id,
      credentialID: "credential-1",
      transports: "internal",
    });
    const options = "/passkey/generate-authenticate-options";
    const verify = "/passkey/verify-authentication";
    for (const refused of [
      await call(options, cookie),
      await call(verify, cookie, { response: {} }),
    ]) {
      expect(refused).toMatchObject({
        status: 403,
        body: { code: "credentialImpersonation" },
      });
    }

    expect((await call(options, target.cookie)).body.allowCredentials).toEqual([
      expect.objectContaining({ id: "credential-1" }),
    ]);
    // Signing in: nobody's session yet, or what is left of an impersonation.
    admin.user.banned = true;
    for (const nobody of ["", cookie]) {
      const { status, body } = await call(options, nobody);
      expect(status).toBe(200);
      expect(body.allowCredentials ?? []).toEqual([]);
      // Past the rule: the ceremony itself has no challenge to answer.
      const answer = await call(verify, nobody, { response: {} });
      expect(answer.body.code).not.toBe("credentialImpersonation");
    }
  });

  it("signs out with the administrator's ban", async () => {
    const { admin, target, cookie } = await impersonation();
    admin.user.banned = true;
    expect(await userOf(cookie)).toBeNull();
    expect(await userOf(target.cookie)).toBe(target.id);
  });

  it("is not extended by a browser that omits dont_remember", async () => {
    const { admin, cookie } = await impersonation();
    await userOf(cookie);
    const [row] = heldBy(admin.id);
    expect(Number(row?.expiresAt)).toBeLessThanOrEqual(Date.now() + HOUR);
  });
});

describe("lib/auth, when the administrator's sessions end", () => {
  it.each(["/revoke-sessions", "/revoke-other-sessions"])(
    "%s ends the impersonation",
    async (path) => {
      const { admin, target, cookie } = await impersonation();
      expect((await call(path, admin.cookie, {})).status).toBe(200);
      expect(heldBy(admin.id)).toEqual([]);
      expect(await userOf(cookie)).toBeNull();
      expect(await userOf(target.cookie)).toBe(target.id);
    }
  );

  it("/revoke-session ends it with the session it names, and only then", async () => {
    const { admin, target, cookie } = await impersonation();
    const other = person("staff");
    // Somebody else's session, and one that does not exist: nothing ends.
    for (const token of [other.token, "missing"]) {
      const { status } = await call("/revoke-session", admin.cookie, { token });
      expect(status).toBe(200);
      expect(await userOf(other.cookie)).toBe(other.id);
      expect(await userOf(cookie)).toBe(target.id);
    }
    // An expired session revokes nothing either; looking it up deletes it.
    const expired = signIn(admin.id);
    const row = memory.session.find((s) => s.token === expired.token);
    Object.assign(row ?? {}, { expiresAt: new Date(Date.now() - 1000) });
    const refused = await call("/revoke-session", expired.cookie, {
      token: admin.token,
    });
    expect(refused.status).toBe(401);
    expect(memory.session.some((s) => s.token === expired.token)).toBe(false);
    expect(await userOf(cookie)).toBe(target.id);

    await call("/revoke-session", admin.cookie, { token: admin.token });
    expect(await userOf(admin.cookie)).toBeNull();
    expect(heldBy(admin.id)).toEqual([]);
    expect(await userOf(cookie)).toBeNull();
  });

  it("/admin/revoke-user-session does the same for another administrator", async () => {
    const owner = person("admin");
    const { admin, cookie } = await impersonation();
    await call("/admin/revoke-user-session", owner.cookie, {
      sessionToken: admin.token,
    });
    expect(heldBy(admin.id)).toEqual([]);
    expect(await userOf(cookie)).toBeNull();
  });

  it("ending an impersonation of an administrator leaves theirs", async () => {
    const owner = person("admin");
    const { admin, cookie } = await impersonation();
    await call("/admin/impersonate-user", owner.cookie, { userId: admin.id });
    const [row] = heldBy(owner.id);
    await call("/admin/revoke-user-session", owner.cookie, {
      sessionToken: row?.token,
    });
    expect(heldBy(owner.id)).toEqual([]);
    expect(await userOf(cookie)).not.toBeNull();
  });
});
