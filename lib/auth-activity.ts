import type { recordActivity } from "@/lib/activity";
import { signInMethodFor } from "@/lib/sign-in-method";

type ActivityInput = Parameters<typeof recordActivity>[0];

type SessionUser = {
  user: { id: string; email: string; twoFactorEnabled?: boolean | null };
};

// Sign-in attempts that are worth a "failed" row: the password step and the
// two second-factor checks. Failed passkey and Microsoft sign-ins are not
// logged.
const FAILED_SIGN_IN_METHODS: Record<string, string> = {
  "/sign-in/email": "password",
  "/two-factor/verify-totp": "password+totp",
  "/two-factor/verify-backup-code": "password+totp",
};

// Revoking every session, or every other one, of the signed-in user. Revoking
// a single session is logged from the session delete hook instead, which sees
// the revoked row (see sessionEndActivityFor).
const SESSION_REVOKE_SCOPES: Record<string, string> = {
  "/revoke-sessions": "all",
  "/revoke-other-sessions": "others",
};

// The admin plugin's endpoints that act on another user (body `userId`). The
// row is the admin's, on the target user; withTargetName adds the target's
// name. Nothing else from the body is kept: set-user-password carries the new
// password.
const ADMIN_ACTIONS: Record<string, string> = {
  "/admin/ban-user": "auth.userBanned",
  "/admin/unban-user": "auth.userUnbanned",
  "/admin/impersonate-user": "auth.impersonated",
  "/admin/set-user-password": "auth.passwordSetByAdmin",
  "/admin/revoke-user-sessions": "auth.userSessionsRevoked",
};

// Pure: turns what a better-auth `after` hook can see into the activity row to
// write, or null when the request is not one we log. The hook only gathers the
// inputs and calls recordActivity (see lib/auth). Request bodies here carry
// passwords and tokens: only the fields named below are ever copied.
export function authActivityFor(input: {
  path: string;
  params?: Record<string, string | undefined>;
  body?: unknown;
  // Set when the request created a session.
  newSession:
    | (SessionUser & {
        session: {
          ipAddress?: string | null;
          userAgent?: string | null;
          signInMethod?: string | null;
        };
      })
    | null;
  // The session the request ran under (better-auth's `ctx.context.session`,
  // which stays the pre-request session), for endpoints on a signed-in user.
  session?: SessionUser | null;
  error: { status: number; code?: string } | null;
  ip: string | null;
  userAgent: string | null;
}): ActivityInput | null {
  const { path, newSession, error } = input;
  const ip = input.ip ?? "";
  const userAgent = input.userAgent ?? "";

  // Confirming a new authenticator: verify-totp from a signed-in user who has
  // not enabled two-factor yet. That is the step that turns it on (and swaps
  // the session), not a sign-in; a wrong code here is a typo, not an attempt.
  const enrolling =
    path === "/two-factor/verify-totp" &&
    input.session != null &&
    input.session.user.twoFactorEnabled === false;
  if (enrolling) {
    if (error || !input.session) return null;
    return userRow("auth.two_factor_enabled", input.session, ip, userAgent);
  }

  const failedMethod = FAILED_SIGN_IN_METHODS[path];
  if (failedMethod && error) {
    const email = (input.body as { email?: unknown } | null | undefined)?.email;
    return {
      actorId: null,
      action: "auth.sign_in_failed",
      data: {
        method: failedMethod,
        email: typeof email === "string" ? email.toLowerCase() : "",
        ip,
        userAgent,
        reason: error.code ?? "unknown",
      },
    };
  }
  if (error) return null;

  if (path === "/two-factor/disable") {
    if (!input.session) return null;
    return userRow("auth.two_factor_disabled", input.session, ip, userAgent);
  }

  // An admin acting on another user. Checked before the sign-in branch:
  // impersonation mints a session for the target, which is not their sign-in.
  const adminAction = ADMIN_ACTIONS[path];
  if (adminAction) {
    const targetId = (input.body as { userId?: unknown } | null | undefined)
      ?.userId;
    if (!input.session || typeof targetId !== "string" || !targetId) {
      return null;
    }
    return {
      actorId: input.session.user.id,
      action: adminAction,
      entityType: "access",
      entityId: targetId,
      data: { userId: targetId, ip, userAgent },
    };
  }

  if (path === "/change-password") {
    if (!input.session) return null;
    const revoke = (input.body as { revokeOtherSessions?: unknown } | null)
      ?.revokeOtherSessions;
    const row = userRow("auth.passwordChanged", input.session, ip, userAgent);
    return {
      ...row,
      data: { revokeOtherSessions: String(revoke === true), ...row.data },
    };
  }

  const revokeScope = SESSION_REVOKE_SCOPES[path];
  if (revokeScope) {
    if (!input.session) return null;
    const row = userRow("auth.sessionRevoked", input.session, ip, userAgent);
    return { ...row, data: { scope: revokeScope, ...row.data } };
  }

  // A passkey registered from any session is a way to sign in strongly later,
  // so adding and removing one is logged under the session user.
  if (path === "/passkey/verify-registration" && input.session) {
    return userRow("auth.passkey_added", input.session, ip, userAgent);
  }
  if (path === "/passkey/delete-passkey" && input.session) {
    return userRow("auth.passkey_removed", input.session, ip, userAgent);
  }

  const method = signInMethodFor(path, input.params);
  if (method && newSession) {
    return {
      actorId: newSession.user.id,
      action: "auth.signed_in",
      entityType: "user",
      entityId: newSession.user.id,
      data: { method, ip, userAgent },
    };
  }
  return null;
}

function userRow(
  action: string,
  session: SessionUser,
  ip: string,
  userAgent: string
): ActivityInput {
  return {
    actorId: session.user.id,
    action,
    entityType: "user",
    entityId: session.user.id,
    data: { ip, userAgent },
  };
}

// Adds the target user's display name (`user`) to a row an admin wrote about
// someone else, and the admin's (`impersonatedBy`) to the end of an
// impersonation session. `nameOf` is lib/activity-names' userNameOf in
// production; it is best-effort, so a failed lookup leaves the name empty and
// the feed falls back to the id.
export async function withTargetName(
  row: ActivityInput,
  nameOf: (id: string) => Promise<string>
): Promise<ActivityInput> {
  if (row.entityType !== "access" || !row.entityId) return row;
  const adminId = row.data.impersonatedById;
  return {
    ...row,
    data: {
      user: await nameOf(row.entityId),
      ...(typeof adminId === "string" && {
        impersonatedBy: await nameOf(adminId),
      }),
      ...row.data,
    },
  };
}

// Pure: the row for a session better-auth deleted (its `session.delete`
// database hook), or null. Sign-out deletes the session inside the endpoint,
// so the `after` hook no longer knows whose it was; the deleted row does.
// Only the session id is kept, never its token.
//
// A session that had already expired is skipped: getSession deletes a stale
// row on whatever path presented it, which is not anyone ending it. An
// impersonation session (`impersonatedBy`, set by the admin plugin) ended by
// sign-out is the admin's doing, on the impersonated user.
export function sessionEndActivityFor(input: {
  path: string;
  session: {
    id: string;
    userId: string;
    expiresAt?: Date | string | null;
    impersonatedBy?: string | null;
  };
  // The user the request ran under (`ctx.context.session`), for the admin
  // endpoint that revokes someone else's session.
  requestUserId?: string | null;
  now?: Date;
  ip: string | null;
  userAgent: string | null;
}): ActivityInput | null {
  const { session, path } = input;
  const now = input.now ?? new Date();
  if (
    session.expiresAt != null &&
    new Date(session.expiresAt).getTime() <= now.getTime()
  ) {
    return null;
  }
  const ip = input.ip ?? "";
  const userAgent = input.userAgent ?? "";
  const adminId = session.impersonatedBy ?? null;

  // An admin's action on the session's user: the admin's row, on that user.
  const onTarget = (action: string, actorId: string, extra = {}) => ({
    actorId,
    action,
    entityType: "access",
    entityId: session.userId,
    data: {
      sessionId: session.id,
      userId: session.userId,
      ...extra,
      ip,
      userAgent,
    },
  });
  const own = {
    actorId: session.userId,
    entityType: "user",
    entityId: session.userId,
  };

  if (path === "/sign-out") {
    if (adminId) {
      return onTarget("auth.signedOut", adminId, {
        impersonatedById: adminId,
      });
    }
    return {
      ...own,
      action: "auth.signedOut",
      data: { sessionId: session.id, ip, userAgent },
    };
  }
  if (path === "/revoke-session") {
    return {
      ...own,
      action: "auth.sessionRevoked",
      data: { scope: "one", sessionId: session.id, ip, userAgent },
    };
  }
  if (path === "/admin/stop-impersonating") {
    return adminId ? onTarget("auth.impersonationStopped", adminId) : null;
  }
  if (path === "/admin/revoke-user-session") {
    return input.requestUserId
      ? onTarget("auth.userSessionRevoked", input.requestUserId)
      : null;
  }
  return null;
}

// Pure: a reset-link request (from sendResetPassword, which better-auth calls
// only for an email that belongs to a user) or a completed reset (from
// onPasswordReset). Neither keeps the email, the link or its token. A request
// is unauthenticated, so nobody is its actor: the row is about the account
// (entity and name) and the completed reset stays the user's own.
export function passwordResetActivityFor(
  action: "auth.passwordResetRequested" | "auth.passwordReset",
  user: { id: string; name?: string | null },
  request: Request | undefined
): ActivityInput {
  const requested = action === "auth.passwordResetRequested";
  return {
    actorId: requested ? null : user.id,
    action,
    entityType: "user",
    entityId: user.id,
    data: {
      ...(requested ? { user: user.name ?? "" } : {}),
      ip: clientIpFrom(request?.headers) ?? "",
      userAgent: request?.headers.get("user-agent") ?? "",
    },
  };
}

// First hop of x-forwarded-for, then cf-connecting-ip (Menara sits behind
// a Cloudflare tunnel).
export function clientIpFrom(headers: Headers | undefined): string | null {
  const forwarded = headers?.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || headers?.get("cf-connecting-ip")?.trim() || null;
}
