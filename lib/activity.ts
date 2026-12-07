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
// keys of lib/activity-via (`viaClient`, the name the feed appends as
// "via {client}", and the client or conversation id); the helper lives
// apart because many tests mock this module wholesale.
export type ActionVia = {
  channel: "ui" | "mcp" | "assistant";
  client?: string;
  clientId?: string;
  conversationId?: string;
};

/**
 * The agent a write path records on its activity row: its channel, the name shown
 * ("via {client}": the MCP client's, or "Assistant"), the MCP client id or
 * the Assistant conversation id, and the agent approval the call consumed.
 */
/** The action and canonical input hash an approval was consumed for. */
export type ApprovalCall = { actionId: string; inputHash: string };

export type WriteVia =
  | {
      /** The agent channel ("via {client}" names it on the feed). */
      channel: "mcp";
      client: string;
      clientId: string;
      conversationId?: undefined;
      approvalId?: string;
      /** The call the approval was consumed for (lib/approvals/consumed). */
      approvalProof?: ApprovalCall;
    }
  | {
      channel: "assistant";
      client: string;
      /** Every Assistant call belongs to one conversation. */
      conversationId: string;
      clientId?: undefined;
      approvalId?: string;
      /** The call the approval was consumed for (lib/approvals/consumed). */
      approvalProof?: ApprovalCall;
    };
