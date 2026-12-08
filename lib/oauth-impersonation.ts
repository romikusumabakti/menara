// MCP grants are never issued in an impersonated session: an admin would set
// an agent to act as the user. Every OAuth provider endpoint that reads the
// browser session (authorize, consent, continue, …) refuses one; only the
// endpoints a client calls with its own credentials (and the discovery and
// registration ones) work without a browser session and are let through.

const NO_BROWSER_SESSION = new Set([
  "/oauth2/token",
  "/oauth2/introspect",
  "/oauth2/revoke",
  "/oauth2/userinfo",
  "/oauth2/register",
  "/oauth2/public-client",
  "/oauth2/end-session",
]);

/** Whether the OAuth provider path may read a browser session. */
export function usesBrowserSession(path: string): boolean {
  return path.startsWith("/oauth2/") && !NO_BROWSER_SESSION.has(path);
}

/**
 * Runs `refuse` when the path reads a browser session and that session is an
 * impersonation. A failing session lookup is not swallowed: the call fails
 * closed.
 */
export async function refuseImpersonatedOAuth(
  path: string,
  lookup: () => Promise<{ session: { impersonatedBy?: unknown } } | null>,
  refuse: () => never
): Promise<void> {
  if (!usesBrowserSession(path)) return;
  const session = await lookup();
  if (session?.session.impersonatedBy) refuse();
}
