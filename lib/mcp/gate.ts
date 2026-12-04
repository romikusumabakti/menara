import { createMcpProtectedRequestHandler } from "@better-auth/mcp";
import { createResourceServerChallenge } from "@better-auth/oauth-provider";
import { getLocalJwksSource } from "@better-auth/oauth-provider/internal";
import { APIError } from "better-auth/api";
import { createInsufficientScopeError } from "better-auth/oauth2";
import { and, eq, lt, sql } from "drizzle-orm";
import {
  type AssistantViewer,
  AssistantViewerError,
  loadAssistantViewer,
} from "@/lib/assistant/viewer";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { mcpGrantUsage, oauthClients, oauthConsents } from "@/lib/db/schema";
import { errorSummary } from "@/lib/error-summary";
import { isMcpEnabled, MCP_RESOURCE, type McpScope } from "./config";
import { isMcpScope } from "./scopes";

/** Who an MCP request runs for, resolved afresh on every request. */
export type McpCaller = {
  viewer: AssistantViewer;
  clientId: string;
  clientName: string;
  /** The token's scopes narrowed to what the grant holds now. */
  scopes: ReadonlySet<McpScope>;
  /** The token's `scope` claim as issued, `offline_access` included. */
  tokenScopes: ReadonlySet<string>;
};

// Bearer tokens only. lib/auth.ts offers no DPoP algorithm, so no token is
// ever DPoP-bound; a request that still presents one (the DPoP scheme, or a
// token carrying cnf.jkt) is refused by better-auth's binding check before any
// proof is read, and a proof that did get that far fails on the empty
// algorithm list. The replay store answers "already seen" for everything, so
// better-auth's database-backed store (whose ids our uuid `verifications.id`
// refuses) is never constructed, let alone written.
const NO_DPOP = {
  signingAlgorithms: [] as string[],
  replayStore: { reserve: () => false },
};

/** The verified access-token claims the gate reads. */
type AccessTokenClaims = {
  sub?: string;
  azp?: unknown;
  scope?: unknown;
  iat?: unknown;
};

/** A JSON-RPC 401/403 carrying the RFC 6750/9728 challenge for `error`. */
function challengeResponse(error: unknown, request: Request): Response {
  const challenge = createResourceServerChallenge(error, MCP_RESOURCE, {
    request,
  });
  if (!challenge) throw error;
  const headers = new Headers(challenge.headers);
  headers.set("Content-Type", "application/json");
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message: challenge.message },
      id: null,
    }),
    { status: challenge.statusCode, headers }
  );
}

/**
 * The 403 step-up challenge for a call the token's scopes do not cover
 * (RFC 6750 §3.1, MCP step-up authorization): `scope` names every scope the
 * client should ask for (the token's own plus the missing ones), so a client
 * that replaces rather than merges its scopes loses none. A client without
 * step-up shows the message, which names them.
 */
export function scopeChallenge(request: Request, scopes: string[]): Response {
  const list = scopes.join(" ");
  return challengeResponse(
    createInsufficientScopeError(
      scopes,
      `This call needs more access. Reconnect the app and approve the scopes: ${list}`
    ),
    request
  );
}

/** A token that verified but no longer stands for an active grant. */
function invalidToken(request: Request, description: string): Response {
  return challengeResponse(
    new APIError("UNAUTHORIZED", {
      message: description,
      error: "invalid_token",
      error_description: description,
    }),
    request
  );
}

/**
 * Verifies the access token as better-auth's requireMcpAuth does, plus the
 * token type: the signature against this instance's own keys (in process),
 * issuer, audience = MCP_RESOURCE, expiry, `typ: at+jwt` (RFC 9068, so an ID
 * token or another JWT signed with the same keys is refused), an `azp`, and
 * the `read` scope (a token without it gets a 403 insufficient_scope
 * challenge). requireMcpAuth cannot add JWT verify options, hence the
 * lower-level handler with the same inputs. Never reads a cookie.
 */
async function verifyToken(
  request: Request
): Promise<{ claims: AccessTokenClaims } | Response> {
  const context = await auth.$context;
  const issuer = context.baseURL;
  if (!issuer) throw new Error("The auth instance has no base URL");
  let claims: AccessTokenClaims | undefined;
  const response = await createMcpProtectedRequestHandler(
    {
      // The in-process key source requireMcpAuth uses (no JWKS request; its
      // fields are internal to the handler's options type), else the same
      // JWKS URL it falls back to.
      jwksUrl:
        context.getPlugin("jwt")?.options?.jwks?.remoteUrl ?? `${issuer}/jwks`,
      // Menara's auth instance is narrower than the generic AuthContext.
      ...getLocalJwksSource(
        context as unknown as Parameters<typeof getLocalJwksSource>[0],
        request
      ),
      issuer,
      audience: MCP_RESOURCE,
      jwtVerifyOptions: { typ: "at+jwt", requiredClaims: ["azp"] },
      requiredScopes: ["read"],
      dpop: NO_DPOP,
    },
    (_request, verified) => {
      claims = verified;
      return new Response(null, { status: 204 });
    }
  )(request);
  return claims ? { claims } : response;
}

/**
 * The grant (user, client) as it stands now: its scopes, the client's name,
 * and when it was approved (the consent row's creation; a scope change
 * updates the row, a revocation deletes it).
 */
async function loadGrant(userId: string, clientId: string) {
  const [row] = await db
    .select({
      scopes: oauthConsents.scopes,
      approvedAt: oauthConsents.createdAt,
      clientName: oauthClients.name,
      disabled: oauthClients.disabled,
    })
    .from(oauthConsents)
    .innerJoin(oauthClients, eq(oauthClients.clientId, oauthConsents.clientId))
    .where(
      and(
        eq(oauthConsents.userId, userId),
        eq(oauthConsents.clientId, clientId)
      )
    )
    .limit(1);
  return row;
}

/** How often a grant's "last used" is written, per (user, client). */
const USAGE_TOUCH_INTERVAL_MS = 60_000;
const lastTouched = new Map<string, number>();

/**
 * Records that the grant was used, at most once a minute per (user, client):
 * skipped in process within the minute, and the upsert itself only moves a
 * timestamp older than a minute (several app instances). Never fails the call.
 */
function touchGrantUsage(userId: string, clientId: string): void {
  const key = `${userId} ${clientId}`;
  const now = Date.now();
  const last = lastTouched.get(key);
  if (last !== undefined && now - last < USAGE_TOUCH_INTERVAL_MS) return;
  lastTouched.set(key, now);
  db.insert(mcpGrantUsage)
    .values({ userId, clientId, lastUsedAt: new Date(now) })
    .onConflictDoUpdate({
      target: [mcpGrantUsage.userId, mcpGrantUsage.clientId],
      set: { lastUsedAt: sql`excluded.last_used_at` },
      setWhere: lt(mcpGrantUsage.lastUsedAt, sql`now() - interval '1 minute'`),
    })
    .catch((error: unknown) => {
      lastTouched.delete(key);
      console.error(
        `[mcp] failed to record grant usage: ${errorSummary(error)}`
      );
    });
}

/** Test hook: forget the in-process usage throttle. */
export function resetGrantUsageThrottle(): void {
  lastTouched.clear();
}

/**
 * Authenticates one request to /api/mcp, or answers it:
 *
 *   1. the instance switch: off → 404, as if Menara had no MCP server;
 *   2. the bearer token (verifyToken): 401 with a resource_metadata
 *      challenge, or 403 insufficient_scope without `read`;
 *   3. the grant: a consent row for (sub, azp) of an enabled client,
 *      approved no later than the token was issued, else 401 invalid_token —
 *      a revoked grant stops a still-valid JWT, also once the user approves
 *      the agent again (a new consent row);
 *   4. the user: loadAssistantViewer(sub), so a ban, a role or a membership
 *      change applies to this very call; unknown or banned → 401
 *      invalid_token;
 *   5. the grant's "last used", at most once a minute.
 *
 * The caller's scopes are the token's, narrowed to what the grant holds now;
 * `tokenScopes` keeps the claim as issued, for the step-up challenge.
 */
export async function authenticateMcpRequest(
  request: Request
): Promise<McpCaller | Response> {
  if (!(await isMcpEnabled())) {
    return new Response("Not Found", { status: 404 });
  }

  const verified = await verifyToken(request);
  if (verified instanceof Response) return verified;
  const { claims } = verified;
  const userId = claims.sub;
  const clientId = typeof claims.azp === "string" ? claims.azp : undefined;
  if (!userId || !clientId) {
    return invalidToken(request, "access token has no user or client");
  }

  const grant = await loadGrant(userId, clientId);
  if (!grant || grant.disabled === true) {
    return invalidToken(request, "the grant is no longer active");
  }
  // better-auth writes the consent's createdAt from a whole-second iat, so a
  // token minted in the second of the approval still compares equal.
  const approvedAtSeconds = Math.floor(grant.approvedAt.getTime() / 1000);
  if (typeof claims.iat !== "number" || claims.iat < approvedAtSeconds) {
    return invalidToken(request, "the token predates the grant");
  }

  let viewer: AssistantViewer;
  try {
    viewer = await loadAssistantViewer(userId);
  } catch (error) {
    if (error instanceof AssistantViewerError) {
      return invalidToken(request, "the user can no longer sign in");
    }
    throw error;
  }

  const granted = new Set(grant.scopes);
  const tokenScopes =
    typeof claims.scope === "string"
      ? claims.scope.split(" ").filter(Boolean)
      : [];
  const scopes = new Set(
    tokenScopes.filter(
      (scope): scope is McpScope => isMcpScope(scope) && granted.has(scope)
    )
  );
  if (!scopes.has("read")) {
    return invalidToken(request, "the grant no longer includes read");
  }

  touchGrantUsage(userId, clientId);
  return {
    viewer,
    clientId,
    clientName: grant.clientName ?? clientId,
    scopes,
    tokenScopes: new Set(tokenScopes),
  };
}
