// What better-auth still answers in an impersonation session. An admin acting
// as somebody must not leave with a way back in (a passkey, a new password,
// an authenticator, a linked account), read one (backup codes, tokens), or
// set an agent to act as them. So the list is of what stays open, and every
// other endpoint is refused, including one a later better-auth version adds.
const OPEN_WHILE_IMPERSONATING = new Set([
  // The impersonation itself: who is signed in, and the two ways out.
  "/get-session",
  "/sign-out",
  "/admin/stop-impersonating",
  // Signing in as somebody proves who it is on its own and replaces the
  // session. The second-factor step is not here: it runs without a session
  // during a sign-in, and with one it changes that person's authenticator.
  // Nor are the passkey endpoints: with a session, their options name that
  // person's passkeys.
  "/sign-in/email",
  "/sign-in/social",
  "/callback/:id",
  // A reset is proven by the link sent to the person's mailbox.
  "/request-password-reset",
  "/reset-password",
  "/reset-password/:token",
  // Public, or called by an OAuth client with its own credentials.
  "/error",
  "/ok",
  "/jwks",
  "/oauth2/token",
  "/oauth2/introspect",
  "/oauth2/revoke",
  "/oauth2/userinfo",
  "/oauth2/register",
  "/oauth2/public-client",
  "/oauth2/end-session",
]);

/** Whether the auth endpoint answers in an impersonation session. */
export function isOpenWhileImpersonating(path: string): boolean {
  return OPEN_WHILE_IMPERSONATING.has(path);
}

/**
 * Runs `refuse` when the endpoint is closed to impersonations and the
 * request's session is one. A failing session lookup is not swallowed: the
 * call fails closed.
 */
export async function refuseImpersonatedAuth(
  path: string,
  lookup: () => Promise<{ session: Record<string, unknown> } | null>,
  refuse: () => never
): Promise<void> {
  if (isOpenWhileImpersonating(path)) return;
  const session = await lookup();
  if (session?.session.impersonatedBy) refuse();
}
