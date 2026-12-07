import {
  hostHeaderValidation,
  originValidation,
} from "@modelcontextprotocol/hono";
import { type AuthInfo, createMcpHandler } from "@modelcontextprotocol/server";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isMcpEnabled, MCP_RESOURCE } from "@/lib/mcp/config";
import {
  authenticateMcpRequest,
  type McpCaller,
  scopeChallenge,
} from "@/lib/mcp/gate";
import { consumeMcpQuota, type McpCallKind } from "@/lib/mcp/rate-limit";
import { createMenaraMcpServer } from "@/lib/mcp/server";
import {
  isWriteCall,
  mayList,
  missingScopes,
  requiredScope,
  stepUpScopes,
} from "@/lib/mcp/tool-access";
import type { AppEnv } from "@/server/context";
import { publicRouter } from "@/server/router";

// The MCP endpoint (Streamable HTTP, stateless). Public to the session
// routers on purpose: agents authenticate with an OAuth bearer token on every
// request (lib/mcp/gate), never with a session cookie, which is also why the
// CSRF guard exempts this path. The SDK's default `legacy: "stateless"`
// keeps 2025-era clients working next to 2026-07-28 ones.

const handler = createMcpHandler(({ authInfo }) =>
  createMenaraMcpServer(callerOf(authInfo))
);

const CALLER = "menaraCaller";

/** The caller authenticateMcpRequest resolved, handed through authInfo. */
function callerOf(authInfo: AuthInfo | undefined): McpCaller {
  const caller = authInfo?.extra?.[CALLER];
  if (!caller) throw new Error("MCP request without an authenticated caller");
  return caller as McpCaller;
}

function authInfoOf(request: Request, caller: McpCaller): AuthInfo {
  const authorization = request.headers.get("authorization") ?? "";
  return {
    token: authorization.replace(/^Bearer\s+/i, ""),
    clientId: caller.clientId,
    scopes: [...caller.scopes],
    resource: new URL(MCP_RESOURCE),
    extra: { [CALLER]: caller },
  };
}

// DNS-rebinding and cross-site protection: the Host must be this instance's
// public host, and an Origin, when a browser sends one, too.
const PUBLIC_HOSTNAME = new URL(MCP_RESOURCE).hostname;

// No sessions, so nothing to GET (a stream) or DELETE. While the instance
// switch is off the endpoint does not exist, whatever the method.
const methodNotAllowed = async (c: Context<AppEnv>) => {
  if (!(await isMcpEnabled())) return c.text("Not Found", 404);
  return c.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    },
    405,
    { Allow: "POST" }
  );
};

/** A JSON-RPC error response with no request id (the request was refused whole). */
function jsonRpcError(
  c: Context<AppEnv>,
  status: 413 | 429,
  message: string,
  data?: Record<string, unknown>,
  headers?: Record<string, string>
) {
  return c.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message, ...(data && { data }) },
      id: null,
    },
    status,
    headers
  );
}

// The SDK's own default (maxRequestBodySize), enforced before the token is
// even read, so an oversized body costs no verification.
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** The name a tools/call body calls, if it is one. */
function calledToolOf(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { method, params } = body as { method?: unknown; params?: unknown };
  if (method !== "tools/call" || typeof params !== "object" || !params) {
    return undefined;
  }
  const name = (params as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

/**
 * The request body, parsed once from a copy and handed to the handler too
 * (`parsedBody`), so the route's checks and the SDK read the same messages.
 * A body that does not parse is `undefined`: the handler then reads the
 * request itself and refuses it.
 */
async function bodyOf(request: Request): Promise<unknown> {
  return request
    .clone()
    .json()
    .catch(() => undefined);
}

/** The body's JSON-RPC messages: a 2025-era batch is several, anything else one. */
function messagesOf(body: unknown): unknown[] {
  return Array.isArray(body) ? body : [body];
}

/**
 * What the request costs against the quota, read from the body and never
 * from `Mcp-Name`: the SDK compares that header with the body only on
 * 2026-07-28 traffic and accepts it Base64-encoded, so it cannot decide
 * alone. Every message of a 2025-era batch counts: one write per call of a
 * tool that may change something (its action's risk; a call that waits for
 * an approval is one), one read per other message; a single request costs
 * one unit.
 */
function quotaCostOf(messages: unknown[]): Record<McpCallKind, number> {
  const write = messages.filter((message) => {
    const name = calledToolOf(message);
    return name !== undefined && isWriteCall(name);
  }).length;
  const read = messages.length - write;
  return { write, read: write > 0 ? read : Math.max(1, read) };
}

/**
 * The step-up challenge when a call of the request needs a scope the grant
 * lacks, else null. Only a tool listed for the caller (by role) can ask for a
 * scope, so no challenge leads to a scope the role could never use; any
 * other name is the handler's to answer. A 2025-era batch is refused whole,
 * naming every missing scope; the challenge asks for the token's own scopes
 * plus those.
 */
function stepUpChallengeOf(
  request: Request,
  caller: McpCaller,
  messages: unknown[]
): Response | null {
  const names = messages
    .map(calledToolOf)
    .filter(
      (name): name is string =>
        name !== undefined &&
        !caller.scopes.has(requiredScope(name)) &&
        mayList(caller, name)
    );
  const missing = missingScopes(names, caller.scopes);
  if (missing.length === 0) return null;
  return scopeChallenge(request, stepUpScopes(caller.tokenScopes, missing));
}

/** Takes the request's cost from each quota; the first one over refuses it. */
async function consumeQuotas(
  caller: McpCaller,
  cost: Record<McpCallKind, number>
): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number }> {
  for (const kind of ["write", "read"] as const) {
    if (cost[kind] === 0) continue;
    const quota = await consumeMcpQuota(
      caller.viewer.userId,
      caller.clientId,
      kind,
      cost[kind]
    );
    if (!quota.ok) return quota;
  }
  return { ok: true };
}

/** Mounted at /api/mcp. */
export const mcpRouter = publicRouter()
  .use(hostHeaderValidation([PUBLIC_HOSTNAME]))
  .use(originValidation([PUBLIC_HOSTNAME]))
  .post(
    "/",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => jsonRpcError(c, 413, "Request body too large."),
    }),
    async (c) => {
      const caller = await authenticateMcpRequest(c.req.raw);
      if (caller instanceof Response) return caller;
      const body = await bodyOf(c.req.raw);
      const messages = messagesOf(body);
      const challenge = stepUpChallengeOf(c.req.raw, caller, messages);
      if (challenge) return challenge;
      const quota = await consumeQuotas(caller, quotaCostOf(messages));
      if (!quota.ok) {
        return jsonRpcError(
          c,
          429,
          "Rate limit exceeded.",
          {
            code: "mcpRateLimited",
            params: { retryAfterSeconds: quota.retryAfterSeconds },
          },
          { "Retry-After": String(quota.retryAfterSeconds) }
        );
      }
      return handler.fetch(c.req.raw, {
        authInfo: authInfoOf(c.req.raw, caller),
        ...(body !== undefined && { parsedBody: body }),
      });
    }
  )
  .get("/", methodNotAllowed)
  .delete("/", methodNotAllowed);
