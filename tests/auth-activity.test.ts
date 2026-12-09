import { describe, expect, test } from "vitest";
import {
  authActivityFor,
  clientIpFrom,
  passwordResetActivityFor,
  sessionEndActivityFor,
  withTargetName,
} from "@/lib/auth-activity";

const user = { id: "u1", email: "ana@example.com" };
const newSession = {
  user,
  session: { ipAddress: null, userAgent: null, signInMethod: "password" },
};
const base = {
  newSession: null,
  error: null,
  ip: "203.0.113.7",
  userAgent: "UA/1",
};

describe("authActivityFor", () => {
  test("logs a password sign-in", () => {
    expect(
      authActivityFor({ ...base, path: "/sign-in/email", newSession })
    ).toEqual({
      actorId: "u1",
      action: "auth.signed_in",
      entityType: "user",
      entityId: "u1",
      data: { method: "password", ip: "203.0.113.7", userAgent: "UA/1" },
    });
  });

  test("uses empty strings for an unknown ip and user agent", () => {
    expect(
      authActivityFor({
        ...base,
        ip: null,
        userAgent: null,
        path: "/sign-in/email",
        newSession,
      })?.data
    ).toEqual({ method: "password", ip: "", userAgent: "" });
  });

  test("logs the method of a second-factor, passkey and Microsoft sign-in", () => {
    const method = (path: string, params?: Record<string, string>) =>
      authActivityFor({ ...base, path, params, newSession })?.data.method;
    expect(method("/two-factor/verify-totp")).toBe("password+totp");
    expect(method("/two-factor/verify-backup-code")).toBe("password+totp");
    expect(method("/passkey/verify-authentication")).toBe("passkey");
  });

  test("logs a Microsoft callback sign-in", () => {
    expect(
      authActivityFor({
        ...base,
        path: "/callback/microsoft",
        params: { id: "microsoft" },
        newSession,
      })?.data.method
    ).toBe("microsoft");
  });

  test("logs nothing for a password step that is waiting on 2FA", () => {
    expect(authActivityFor({ ...base, path: "/sign-in/email" })).toBeNull();
  });

  test("logs a failed password sign-in without an actor", () => {
    expect(
      authActivityFor({
        ...base,
        path: "/sign-in/email",
        body: { email: "Ana@Example.COM", password: "x" },
        error: { status: 401, code: "INVALID_EMAIL_OR_PASSWORD" },
      })
    ).toEqual({
      actorId: null,
      action: "auth.sign_in_failed",
      data: {
        method: "password",
        email: "ana@example.com",
        ip: "203.0.113.7",
        userAgent: "UA/1",
        reason: "INVALID_EMAIL_OR_PASSWORD",
      },
    });
  });

  test("falls back to an unknown reason and an empty email", () => {
    expect(
      authActivityFor({
        ...base,
        path: "/sign-in/email",
        error: { status: 500 },
      })?.data
    ).toMatchObject({ email: "", reason: "unknown" });
  });

  test("logs a failed second-factor check with no email", () => {
    for (const path of [
      "/two-factor/verify-totp",
      "/two-factor/verify-backup-code",
    ]) {
      expect(
        authActivityFor({
          ...base,
          path,
          body: { code: "123456" },
          error: { status: 401, code: "INVALID_CODE" },
        })
      ).toMatchObject({
        actorId: null,
        action: "auth.sign_in_failed",
        data: { method: "password+totp", email: "", reason: "INVALID_CODE" },
      });
    }
  });

  test("does not log failed passkey or Microsoft sign-ins", () => {
    for (const path of ["/passkey/verify-authentication", "/callback/:id"]) {
      expect(
        authActivityFor({ ...base, path, error: { status: 401 } })
      ).toBeNull();
    }
  });

  test("logs two-factor disable under the session user", () => {
    expect(
      authActivityFor({
        ...base,
        path: "/two-factor/disable",
        session: { user },
      })
    ).toEqual({
      actorId: "u1",
      action: "auth.two_factor_disabled",
      entityType: "user",
      entityId: "u1",
      data: { ip: "203.0.113.7", userAgent: "UA/1" },
    });
  });

  test("logs passkey registration and removal under the session user", () => {
    for (const [path, action] of [
      ["/passkey/verify-registration", "auth.passkey_added"],
      ["/passkey/delete-passkey", "auth.passkey_removed"],
    ] as const) {
      expect(authActivityFor({ ...base, path, session: { user } })).toEqual({
        actorId: "u1",
        action,
        entityType: "user",
        entityId: "u1",
        data: { ip: "203.0.113.7", userAgent: "UA/1" },
      });
    }
  });

  test("does not log a failed passkey change or one without a session", () => {
    for (const path of [
      "/passkey/verify-registration",
      "/passkey/delete-passkey",
    ]) {
      expect(
        authActivityFor({
          ...base,
          path,
          session: { user },
          error: { status: 400 },
        })
      ).toBeNull();
      expect(authActivityFor({ ...base, path })).toBeNull();
    }
  });

  test("does not log /two-factor/enable, which only issues the secret", () => {
    expect(
      authActivityFor({
        ...base,
        path: "/two-factor/enable",
        session: { user },
      })
    ).toBeNull();
  });

  describe("enrollment confirm (verify-totp with a session, not yet enabled)", () => {
    const session = { user: { ...user, twoFactorEnabled: false } };

    test("logs two_factor_enabled and no sign-in", () => {
      expect(
        authActivityFor({
          ...base,
          path: "/two-factor/verify-totp",
          session,
          newSession: { ...newSession, session: { signInMethod: "password" } },
        })
      ).toEqual({
        actorId: "u1",
        action: "auth.two_factor_enabled",
        entityType: "user",
        entityId: "u1",
        data: { ip: "203.0.113.7", userAgent: "UA/1" },
      });
    });

    test("logs nothing for a wrong code", () => {
      expect(
        authActivityFor({
          ...base,
          path: "/two-factor/verify-totp",
          session,
          error: { status: 401, code: "INVALID_CODE" },
        })
      ).toBeNull();
    });
  });

  test("a sign-in verify-totp (no session) is unchanged", () => {
    expect(
      authActivityFor({ ...base, path: "/two-factor/verify-totp", newSession })
        ?.action
    ).toBe("auth.signed_in");
    expect(
      authActivityFor({
        ...base,
        path: "/two-factor/verify-totp",
        session: null,
        error: { status: 401, code: "INVALID_CODE" },
      })?.action
    ).toBe("auth.sign_in_failed");
  });

  test("does not log a failed two-factor change or one without a session", () => {
    const session = { user };
    expect(
      authActivityFor({
        ...base,
        path: "/two-factor/disable",
        session,
        error: { status: 400, code: "INVALID_PASSWORD" },
      })
    ).toBeNull();
    expect(
      authActivityFor({ ...base, path: "/two-factor/disable" })
    ).toBeNull();
  });

  test("ignores other paths", () => {
    expect(
      authActivityFor({
        ...base,
        path: "/sign-out",
        newSession,
        session: { user },
      })
    ).toBeNull();
    expect(
      authActivityFor({ ...base, path: "/get-session", newSession })
    ).toBeNull();
  });
});

describe("password and session changes (authActivityFor)", () => {
  const session = { user };
  const secrets = ["old-Secret-1", "new-Secret-2", "tok_SESSION_abc"];

  test("logs a password change without either password", () => {
    const row = authActivityFor({
      ...base,
      path: "/change-password",
      session,
      body: {
        currentPassword: "old-Secret-1",
        newPassword: "new-Secret-2",
        revokeOtherSessions: true,
      },
    });
    expect(row).toEqual({
      actorId: "u1",
      action: "auth.passwordChanged",
      entityType: "user",
      entityId: "u1",
      data: {
        revokeOtherSessions: "true",
        ip: "203.0.113.7",
        userAgent: "UA/1",
      },
    });
    for (const secret of secrets) {
      expect(JSON.stringify(row)).not.toContain(secret);
    }
  });

  test("a password change that keeps other sessions says so", () => {
    expect(
      authActivityFor({
        ...base,
        path: "/change-password",
        session,
        body: { currentPassword: "a", newPassword: "b" },
      })?.data.revokeOtherSessions
    ).toBe("false");
  });

  test("a failed password change or one without a session logs nothing", () => {
    expect(
      authActivityFor({
        ...base,
        path: "/change-password",
        session,
        error: { status: 400, code: "INVALID_PASSWORD" },
      })
    ).toBeNull();
    expect(authActivityFor({ ...base, path: "/change-password" })).toBeNull();
  });

  test("logs revoking all and all other sessions with their scope", () => {
    for (const [path, scope] of [
      ["/revoke-sessions", "all"],
      ["/revoke-other-sessions", "others"],
    ] as const) {
      expect(authActivityFor({ ...base, path, session })).toEqual({
        actorId: "u1",
        action: "auth.sessionRevoked",
        entityType: "user",
        entityId: "u1",
        data: { scope, ip: "203.0.113.7", userAgent: "UA/1" },
      });
      expect(
        authActivityFor({ ...base, path, session, error: { status: 500 } })
      ).toBeNull();
    }
  });

  test("revoke-session is left to the session delete hook", () => {
    expect(
      authActivityFor({
        ...base,
        path: "/revoke-session",
        session,
        body: { token: "tok_SESSION_abc" },
      })
    ).toBeNull();
  });
});

describe("admin-plugin endpoints (authActivityFor)", () => {
  const admin = { user: { id: "a1", email: "admin@example.com" } };

  test("logs each admin action under the admin, on the target user", () => {
    for (const [path, action] of [
      ["/admin/ban-user", "auth.userBanned"],
      ["/admin/unban-user", "auth.userUnbanned"],
      ["/admin/impersonate-user", "auth.impersonated"],
      ["/admin/set-user-password", "auth.passwordSetByAdmin"],
      ["/admin/revoke-user-sessions", "auth.userSessionsRevoked"],
    ] as const) {
      expect(
        authActivityFor({
          ...base,
          path,
          session: admin,
          body: { userId: "u2" },
        })
      ).toEqual({
        actorId: "a1",
        action,
        entityType: "access",
        entityId: "u2",
        data: { userId: "u2", ip: "203.0.113.7", userAgent: "UA/1" },
      });
    }
  });

  test("never records the password an admin sets", () => {
    const row = authActivityFor({
      ...base,
      path: "/admin/set-user-password",
      session: admin,
      body: { userId: "u2", newPassword: "admin-Set-Secret-9" },
    });
    expect(row?.action).toBe("auth.passwordSetByAdmin");
    expect(JSON.stringify(row)).not.toContain("admin-Set-Secret-9");
  });

  test("an impersonation is not logged as the target's sign-in", () => {
    expect(
      authActivityFor({
        ...base,
        path: "/admin/impersonate-user",
        session: admin,
        body: { userId: "u2" },
        newSession: {
          user: { id: "u2", email: "dana@example.com" },
          session: { signInMethod: null },
        },
      })?.action
    ).toBe("auth.impersonated");
  });

  test("a refused admin action, or one without a session or target, logs nothing", () => {
    expect(
      authActivityFor({
        ...base,
        path: "/admin/ban-user",
        session: admin,
        body: { userId: "u2" },
        error: { status: 403, code: "STRONG_SIGN_IN_REQUIRED" },
      })
    ).toBeNull();
    expect(
      authActivityFor({
        ...base,
        path: "/admin/ban-user",
        body: { userId: "u2" },
      })
    ).toBeNull();
    expect(
      authActivityFor({ ...base, path: "/admin/ban-user", session: admin })
    ).toBeNull();
  });
});

describe("withTargetName", () => {
  test("adds the target user's name to an admin row", async () => {
    const row = authActivityFor({
      ...base,
      path: "/admin/ban-user",
      session: { user: { id: "a1", email: "admin@example.com" } },
      body: { userId: "u2" },
    });
    if (!row) throw new Error("expected a row");
    const named = await withTargetName(row, async (id) =>
      id === "u2" ? "Dana" : ""
    );
    expect(named.data).toEqual({
      user: "Dana",
      userId: "u2",
      ip: "203.0.113.7",
      userAgent: "UA/1",
    });
  });

  test("names the admin who ended an impersonation session", async () => {
    const row = sessionEndActivityFor({
      path: "/sign-out",
      session: {
        id: "s-imp",
        userId: "u2",
        expiresAt: new Date(Date.now() + 60_000),
        impersonatedBy: "a1",
      },
      ip: null,
      userAgent: null,
    });
    if (!row) throw new Error("expected a row");
    const names: Record<string, string> = { a1: "Ana", u2: "Dana" };
    const named = await withTargetName(row, async (id) => names[id] ?? "");
    expect(named.data).toMatchObject({
      user: "Dana",
      impersonatedBy: "Ana",
      impersonatedById: "a1",
    });
  });

  test("leaves a row about the actor themself untouched", async () => {
    const row = authActivityFor({
      ...base,
      path: "/two-factor/disable",
      session: { user },
    });
    if (!row) throw new Error("expected a row");
    const nameOf = async () => "Never";
    expect(await withTargetName(row, nameOf)).toEqual(row);
  });
});

describe("sessionEndActivityFor (session delete hook)", () => {
  const now = new Date("2026-12-01T10:00:00Z");
  const ended = {
    id: "s-9",
    userId: "u1",
    token: "tok_SESSION_abc",
    expiresAt: new Date("2026-12-02T10:00:00Z"),
    impersonatedBy: null,
  };
  const impersonation = { ...ended, id: "s-imp", impersonatedBy: "a1" };

  test("logs a sign-out with the session id, never its token", () => {
    const row = sessionEndActivityFor({
      path: "/sign-out",
      session: ended,
      now,
      ip: "203.0.113.7",
      userAgent: "UA/1",
    });
    expect(row).toEqual({
      actorId: "u1",
      action: "auth.signedOut",
      entityType: "user",
      entityId: "u1",
      data: { sessionId: "s-9", ip: "203.0.113.7", userAgent: "UA/1" },
    });
    expect(JSON.stringify(row)).not.toContain("tok_SESSION_abc");
  });

  test("logs revoking one session with scope one, never its token", () => {
    const row = sessionEndActivityFor({
      path: "/revoke-session",
      session: ended,
      now,
      ip: null,
      userAgent: null,
    });
    expect(row).toEqual({
      actorId: "u1",
      action: "auth.sessionRevoked",
      entityType: "user",
      entityId: "u1",
      data: { scope: "one", sessionId: "s-9", ip: "", userAgent: "" },
    });
    expect(JSON.stringify(row)).not.toContain("tok_SESSION_abc");
  });

  test("attributes the end of an impersonation session to the admin", () => {
    const row = sessionEndActivityFor({
      path: "/sign-out",
      session: impersonation,
      now,
      ip: "203.0.113.7",
      userAgent: "UA/1",
    });
    expect(row).toEqual({
      actorId: "a1",
      action: "auth.signedOut",
      entityType: "access",
      entityId: "u1",
      data: {
        sessionId: "s-imp",
        userId: "u1",
        impersonatedById: "a1",
        ip: "203.0.113.7",
        userAgent: "UA/1",
      },
    });
    expect(JSON.stringify(row)).not.toContain("tok_SESSION_abc");
  });

  test("logs stopping an impersonation under the admin, on the target", () => {
    const row = sessionEndActivityFor({
      path: "/admin/stop-impersonating",
      session: impersonation,
      now,
      ip: "203.0.113.7",
      userAgent: "UA/1",
    });
    expect(row).toEqual({
      actorId: "a1",
      action: "auth.impersonationStopped",
      entityType: "access",
      entityId: "u1",
      data: {
        sessionId: "s-imp",
        userId: "u1",
        ip: "203.0.113.7",
        userAgent: "UA/1",
      },
    });
    expect(JSON.stringify(row)).not.toContain("tok_SESSION_abc");
    // Not an impersonation session: the endpoint refuses it anyway.
    expect(
      sessionEndActivityFor({
        path: "/admin/stop-impersonating",
        session: ended,
        now,
        ip: null,
        userAgent: null,
      })
    ).toBeNull();
  });

  test("logs an admin revoking one session of another user", () => {
    const row = sessionEndActivityFor({
      path: "/admin/revoke-user-session",
      session: ended,
      requestUserId: "a1",
      now,
      ip: "203.0.113.7",
      userAgent: "UA/1",
    });
    expect(row).toEqual({
      actorId: "a1",
      action: "auth.userSessionRevoked",
      entityType: "access",
      entityId: "u1",
      data: {
        sessionId: "s-9",
        userId: "u1",
        ip: "203.0.113.7",
        userAgent: "UA/1",
      },
    });
    expect(JSON.stringify(row)).not.toContain("tok_SESSION_abc");
    expect(
      sessionEndActivityFor({
        path: "/admin/revoke-user-session",
        session: ended,
        now,
        ip: null,
        userAgent: null,
      })
    ).toBeNull();
  });

  test("logs nothing for a session that had already expired", () => {
    // getSession deletes a stale session on the same request path; that is
    // not the user signing out or revoking it.
    for (const path of [
      "/sign-out",
      "/revoke-session",
      "/admin/stop-impersonating",
      "/admin/revoke-user-session",
    ]) {
      for (const expiresAt of [now, new Date("2026-11-30T10:00:00Z")]) {
        expect(
          sessionEndActivityFor({
            path,
            session: { ...impersonation, expiresAt },
            requestUserId: "a1",
            now,
            ip: null,
            userAgent: null,
          }),
          path
        ).toBeNull();
      }
    }
  });

  test("ignores session deletes from any other path", () => {
    for (const path of [
      "/change-password",
      "/revoke-sessions",
      "/revoke-other-sessions",
      "/admin/ban-user",
      "",
    ]) {
      expect(
        sessionEndActivityFor({
          path,
          session: ended,
          now,
          ip: null,
          userAgent: null,
        })
      ).toBeNull();
    }
  });
});

describe("passwordResetActivityFor", () => {
  const request = new Request("https://menara.example.com/api/auth/x", {
    headers: { "x-forwarded-for": "198.51.100.4", "user-agent": "UA/2" },
  });

  test("records a reset request under the user, without email, URL or token", () => {
    const row = passwordResetActivityFor(
      "auth.passwordResetRequested",
      { ...user, name: "Ana" },
      request
    );
    // The request is unauthenticated: nobody is the actor.
    expect(row).toEqual({
      actorId: null,
      action: "auth.passwordResetRequested",
      entityType: "user",
      entityId: "u1",
      data: { user: "Ana", ip: "198.51.100.4", userAgent: "UA/2" },
    });
    expect(JSON.stringify(row)).not.toContain("ana@example.com");
  });

  test("records a completed reset under the user", () => {
    expect(
      passwordResetActivityFor("auth.passwordReset", user, undefined)
    ).toEqual({
      actorId: "u1",
      action: "auth.passwordReset",
      entityType: "user",
      entityId: "u1",
      data: { ip: "", userAgent: "" },
    });
  });
});

describe("clientIpFrom", () => {
  test("prefers the first x-forwarded-for hop, then cf-connecting-ip", () => {
    expect(
      clientIpFrom(
        new Headers({
          "x-forwarded-for": "198.51.100.1, 10.0.0.2",
          "cf-connecting-ip": "203.0.113.9",
        })
      )
    ).toBe("198.51.100.1");
    expect(
      clientIpFrom(new Headers({ "cf-connecting-ip": "203.0.113.9" }))
    ).toBe("203.0.113.9");
    expect(clientIpFrom(new Headers())).toBeNull();
    expect(clientIpFrom(undefined)).toBeNull();
  });
});
