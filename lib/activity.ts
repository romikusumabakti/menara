import { db } from "@/lib/db";
import { activityLog } from "@/lib/db/schema";

// Append one event to the org-wide activity feed. Best-effort: a logging failure
// must never break the mutation that triggered it, so errors are swallowed after
// a console warning. `data` is denormalized display params for the i18n template
// keyed by `action` (see the /activity page renderer).
export async function recordActivity(input: {
  actorId?: string | null;
  action: string;
  entityType?: string;
  entityId?: string;
  data: Record<string, string | number>;
}): Promise<void> {
  try {
    await db.insert(activityLog).values({
      actorId: input.actorId ?? null,
      action: input.action,
      entityType: input.entityType ?? null,
      entityId: input.entityId ?? null,
      data: input.data,
    });
  } catch (error) {
    console.error("recordActivity failed:", error);
  }
}

// The channel a write came through: the UI, an MCP client (OAuth client
// name and id) or an Assistant conversation. Its activity row adds the flat
// keys `viaClient` (name) and `viaClientId`, and the feed appends
// "via {client}". Callers spread it inline (`...(via && {...})`) rather than
// through a helper here: many tests mock this module wholesale.
export type ActionVia = {
  channel: "ui" | "mcp" | "assistant";
  client?: string;
  clientId?: string;
  conversationId?: string;
};

/**
 * The MCP shape of ActionVia the existing write paths pass, plus the agent
 * approval the call consumed (recorded as `approvalId` next to the client).
 */
export type WriteVia = Required<Pick<ActionVia, "client" | "clientId">> & {
  approvalId?: string;
};
