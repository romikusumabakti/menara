import { consumeMinuteQuota } from "@/lib/rate-limit";

// Per user + client MCP quota: a fixed one-minute window counted in Valkey
// (lib/rate-limit.ts). The limit protects the instance from a runaway agent;
// a Valkey that cannot answer lets the call through.

export { setRateLimitConnectionForTests } from "@/lib/rate-limit";

export type McpCallKind = "read" | "write";

const LIMITS: Record<McpCallKind, number> = { read: 120, write: 20 };

/**
 * Counts `units` MCP calls of `kind` (one, or each write call of a legacy
 * batch) for (user, client) in the current minute; over the limit it answers
 * how long until the window turns.
 */
export function consumeMcpQuota(
  userId: string,
  clientId: string,
  kind: McpCallKind,
  units = 1
): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number }> {
  return consumeMinuteQuota(
    `mcp:rl:${kind}:${userId}:${clientId}`,
    LIMITS[kind],
    units
  );
}
