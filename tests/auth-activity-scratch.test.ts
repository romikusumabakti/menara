import { execFileSync, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/lib/db/schema";

// Sign-out, password and session changes and the admin-plugin endpoints,
// driven through the real better-auth handler as lib/auth configures it, on a
// real Postgres: proves each hook point sees the user, and that no password,
// token or reset link reaches activity_log. Same setup as
// activity-feed-scratch.test.ts: the local menara-postgres container, a
// scratch database migrated with `menara migrate` and dropped afterwards.
//
//   ACTIVITY_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/auth-activity-scratch.test.ts
const enabled = process.env.ACTIVITY_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "auth_activity_scratch";
const BASE = "http://localhost:3000";
const AUTH_SECRET = "scratch-only-secret-0123456789abcdef";

const ADMIN = "00000000-0000-7000-8000-00000000b001";
const DANA = "00000000-0000-7000-8000-00000000b002";
const PASSWORD = "Probe-Pass-123";
const CHANGED_PASSWORD = "Probe-Changed-456";
const RESET_PASSWORD = "Probe-Reset-789";
const ADMIN_SET_PASSWORD = "Probe-AdminSet-012";

const mail = vi.hoisted(() => ({ resetUrls: [] as string[] }));
vi.mock("@/lib/email/send", () => ({
  sendResetPasswordEmail: async (_to: string, args: { resetUrl: string }) => {
    mail.resetUrls.push(args.resetUrl);
  },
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

describe.skipIf(!enabled)("auth activity through better-auth", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previous: Record<string, string | undefined> = {};
  let auth: typeof import("@/lib/auth").auth;

  async function call(
    path: string,
    body: unknown,
    cookie = ""
  ): Promise<{ status: number; cookie: string; cookies: string }> {
    const response = await auth.handler(
      new Request(`${BASE}/api/auth${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE,
          "user-agent": "Probe/1",
          "x-forwarded-for": "198.51.100.9",
          ...(cookie && { cookie }),
        },
        body: JSON.stringify(body ?? {}),
      })
    );
    const set = (response.headers.getSetCookie?.() ?? [])
      .map((c) => c.split(";")[0] ?? "")
      .filter((c) => !c.endsWith("="));
    const session = set.find((c) => c.includes("session_token="));
    return {
      status: response.status,
      cookie: session ?? "",
      // Every cookie set (impersonation also sets the admin_session cookie).
      cookies: set.join("; "),
    };
  }

  // A session row that has already expired, with a validly signed cookie
  // (better-call's format: `token.base64(hmac-sha256)`, URL-encoded).
  async function expiredSession(userId: string, cookieName: string) {
    const token = randomBytes(24).toString("hex");
    const id = Bun.randomUUIDv7();
    await d.insert(schema.sessions).values({
      id,
      userId,
      token,
      expiresAt: new Date(Date.now() - 60_000),
    });
    const signature = createHmac("sha256", AUTH_SECRET)
      .update(token)
      .digest("base64");
    return {
      id,
      token,
      cookie: `${cookieName}=${encodeURIComponent(`${token}.${signature}`)}`,
    };
  }

  const impersonationSessions = async () =>
    (await sessionsOf(DANA)).filter((s) => s.impersonatedBy === ADMIN);

  async function signIn(email: string, password: string) {
    const result = await call("/sign-in/email", { email, password });
    expect(result.status).toBe(200);
    return result.cookie;
  }

  const sessionsOf = (userId: string) =>
    d
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, userId))
      .orderBy(asc(schema.sessions.createdAt));

  beforeAll(async () => {
    const pgPassword = encodeURIComponent(
      execFileSync("podman", [
        "exec",
        CONTAINER,
        "printenv",
        "POSTGRES_PASSWORD",
      ])
        .toString()
        .trim()
    );
    const url = `postgres://postgres:${pgPassword}@127.0.0.1:5432/${DB_NAME}`;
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

    const hash = await (await auth.$context).password.hash(PASSWORD);
    for (const [id, name, role] of [
      [ADMIN, "Ana", "admin"],
      [DANA, "Dana", "staff"],
    ] as const) {
      const email = `${name.toLowerCase()}@example.com`;
      await d.insert(schema.users).values({ id, name, email, role });
      await d.insert(schema.accounts).values({
        id: Bun.randomUUIDv7(),
        userId: id,
        accountId: id,
        providerId: "credential",
        password: hash,
      });
    }
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("records each event with the user, and no secret", async () => {
    // Five sign-ins: the /sign-in/email rate limit.
    const d1 = await signIn("dana@example.com", PASSWORD);
    await signIn("dana@example.com", PASSWORD);
    await signIn("dana@example.com", PASSWORD);
    const [s1, s2] = await sessionsOf(DANA);
    if (!s1 || !s2) throw new Error("expected Dana's sessions");

    // An expired session that getSession (or sign-out) deletes on these
    // paths is not the user ending it: no row.
    const cookieName = d1.split("=")[0] ?? "";
    const staleOut = await expiredSession(DANA, cookieName);
    expect((await call("/sign-out", {}, staleOut.cookie)).status).toBe(200);
    const staleRevoke = await expiredSession(DANA, cookieName);
    expect(
      (
        await call(
          "/revoke-session",
          { token: staleRevoke.token },
          staleRevoke.cookie
        )
      ).status
    ).toBe(401);
    const left = (await sessionsOf(DANA)).map((s) => s.id);
    expect(left).not.toContain(staleOut.id);
    expect(left).not.toContain(staleRevoke.id);

    expect(
      (await call("/revoke-session", { token: s2.token }, d1)).status
    ).toBe(200);
    const changed = await call(
      "/change-password",
      {
        currentPassword: PASSWORD,
        newPassword: CHANGED_PASSWORD,
        revokeOtherSessions: false,
      },
      d1
    );
    expect(changed.status).toBe(200);
    expect((await call("/revoke-other-sessions", {}, d1)).status).toBe(200);
    expect((await call("/sign-out", {}, d1)).status).toBe(200);

    const d4 = await signIn("dana@example.com", CHANGED_PASSWORD);
    expect((await call("/revoke-sessions", {}, d4)).status).toBe(200);

    expect(
      (
        await call("/request-password-reset", {
          email: "dana@example.com",
          redirectTo: "/reset-password",
        })
      ).status
    ).toBe(200);
    expect(
      (
        await call("/request-password-reset", {
          email: "nobody@example.com",
          redirectTo: "/reset-password",
        })
      ).status
    ).toBe(200);
    const resetUrl = mail.resetUrls[0] ?? "";
    const resetToken =
      new URL(resetUrl).pathname.split("/").pop() ?? "missing-token";
    expect(
      (
        await call("/reset-password", {
          token: resetToken,
          newPassword: RESET_PASSWORD,
        })
      ).status
    ).toBe(200);

    // The admin endpoints need a strong sign-in: upgrade the password session.
    const a1 = await signIn("ana@example.com", PASSWORD);
    await d
      .update(schema.sessions)
      .set({ signInMethod: "passkey" })
      .where(eq(schema.sessions.userId, ADMIN));
    for (const [path, body] of [
      [
        "/admin/set-user-password",
        { userId: DANA, newPassword: ADMIN_SET_PASSWORD },
      ],
      ["/admin/revoke-user-sessions", { userId: DANA }],
      ["/admin/ban-user", { userId: DANA }],
      ["/admin/unban-user", { userId: DANA }],
    ] as const) {
      expect((await call(path, body, a1)).status, path).toBe(200);
    }

    const impersonate = async () => {
      const result = await call(
        "/admin/impersonate-user",
        { userId: DANA },
        a1
      );
      expect(result.status).toBe(200);
      const [session] = await impersonationSessions();
      if (!session) throw new Error("expected an impersonation session");
      return { ...result, session };
    };

    // Stopping an impersonation. The app's strong-sign-in rule for /admin/*
    // refuses it from the (method-less) impersonation session; upgrade it to
    // reach the endpoint.
    const imp1 = await impersonate();
    expect(
      (await call("/admin/stop-impersonating", {}, imp1.cookies)).status
    ).toBe(403);
    await d
      .update(schema.sessions)
      .set({ signInMethod: "passkey" })
      .where(eq(schema.sessions.id, imp1.session.id));
    expect(
      (await call("/admin/stop-impersonating", {}, imp1.cookies)).status
    ).toBe(200);

    // Signing out of an impersonation session is the admin's doing.
    const imp2 = await impersonate();
    expect((await call("/sign-out", {}, imp2.cookie)).status).toBe(200);

    // An admin revoking one session of Dana's.
    const imp3 = await impersonate();
    expect(
      (
        await call(
          "/admin/revoke-user-session",
          { sessionToken: imp3.session.token },
          a1
        )
      ).status
    ).toBe(200);

    const probe = { ip: "198.51.100.9", userAgent: "Probe/1" };
    const target = { user: "Dana", userId: DANA, ...probe };
    const expected = [
      {
        actorId: DANA,
        action: "auth.sessionRevoked",
        entityId: DANA,
        data: { scope: "one", sessionId: s2.id, ...probe },
      },
      {
        actorId: DANA,
        action: "auth.passwordChanged",
        entityId: DANA,
        data: { revokeOtherSessions: "false", ...probe },
      },
      {
        actorId: DANA,
        action: "auth.sessionRevoked",
        entityId: DANA,
        data: { scope: "others", ...probe },
      },
      {
        actorId: DANA,
        action: "auth.signedOut",
        entityId: DANA,
        data: { sessionId: s1.id, ...probe },
      },
      {
        actorId: DANA,
        action: "auth.sessionRevoked",
        entityId: DANA,
        data: { scope: "all", ...probe },
      },
      {
        actorId: null,
        action: "auth.passwordResetRequested",
        entityId: DANA,
        data: { user: "Dana", ...probe },
      },
      {
        actorId: DANA,
        action: "auth.passwordReset",
        entityId: DANA,
        data: probe,
      },
      ...[
        "auth.passwordSetByAdmin",
        "auth.userSessionsRevoked",
        "auth.userBanned",
        "auth.userUnbanned",
        "auth.impersonated",
        "auth.impersonated",
        "auth.impersonated",
      ].map((action) => ({
        actorId: ADMIN,
        action,
        entityId: DANA,
        data: target,
      })),
      {
        actorId: ADMIN,
        action: "auth.impersonationStopped",
        entityId: DANA,
        data: { sessionId: imp1.session.id, ...target },
      },
      {
        actorId: ADMIN,
        action: "auth.signedOut",
        entityId: DANA,
        data: {
          sessionId: imp2.session.id,
          impersonatedById: ADMIN,
          impersonatedBy: "Ana",
          ...target,
        },
      },
      {
        actorId: ADMIN,
        action: "auth.userSessionRevoked",
        entityId: DANA,
        data: { sessionId: imp3.session.id, ...target },
      },
    ];

    // The rows are written without being awaited, and the ones that read a
    // name may land out of request order: wait for all, compare as a set.
    const readLogged = async () =>
      (
        await d
          .select()
          .from(schema.activityLog)
          .orderBy(asc(schema.activityLog.createdAt))
      ).filter((r) => r.action !== "auth.signed_in");
    await vi.waitFor(
      async () =>
        expect((await readLogged()).length).toBeGreaterThanOrEqual(
          expected.length
        ),
      { timeout: 5_000, interval: 50 }
    );
    const rows = await d.select().from(schema.activityLog);
    const logged = rows
      .filter((r) => r.action !== "auth.signed_in")
      .map((r) => ({
        actorId: r.actorId,
        action: r.action,
        entityId: r.entityId,
        data: r.data,
      }));
    expect(logged).toHaveLength(expected.length);
    expect(logged).toEqual(expect.arrayContaining(expected));

    const json = JSON.stringify(rows);
    for (const secret of [
      PASSWORD,
      CHANGED_PASSWORD,
      RESET_PASSWORD,
      ADMIN_SET_PASSWORD,
      resetToken,
      s1.token,
      s2.token,
      staleOut.token,
      staleRevoke.token,
      imp1.session.token,
      imp2.session.token,
      imp3.session.token,
      "nobody@example.com",
    ]) {
      expect(json).not.toContain(secret);
    }
    // The reset rows keep neither the address nor the link.
    for (const row of rows.filter((r) =>
      r.action.startsWith("auth.passwordReset")
    )) {
      expect(JSON.stringify(row)).not.toContain("dana@example.com");
    }
  }, 60_000);
});
