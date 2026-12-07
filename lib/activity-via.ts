import type { ActionContext } from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";

// The flat keys a write's activity row records for the channel it came
// through (lib/activity WriteVia, made from the call's via by writeViaOf):
// `viaChannel` (mcp or assistant); `viaClient`, the name the feed shows as
// "via {client}" (the MCP client's, or "Assistant"); `viaClientId` (an MCP
// client) or `viaConversationId` (an Assistant conversation); and the
// approval the call consumed. A UI write records none. Kept apart from
// lib/activity, which many tests mock wholesale.

export function viaActivityData(
  via: WriteVia | undefined
): Record<string, string> {
  if (!via) return {};
  return {
    viaChannel: via.channel,
    viaClient: via.client,
    ...(via.clientId && { viaClientId: via.clientId }),
    ...(via.conversationId && { viaConversationId: via.conversationId }),
    ...(via.approvalId && { approvalId: via.approvalId }),
  };
}

/** How the Assistant is named on activity rows ("via Assistant"). */
const ASSISTANT_CLIENT = "Assistant";

/**
 * The `via` a tool core records on its activity row: the MCP client (name
 * and id), or the Assistant and its conversation, plus the approval the
 * call consumed. A UI call records none.
 */
export function writeViaOf(
  ctx: Pick<ActionContext, "via" | "approvalId">
): WriteVia | undefined {
  const { via, approvalId } = ctx;
  if (via.channel === "ui") return undefined;
  const base: WriteVia =
    via.channel === "assistant"
      ? {
          channel: "assistant",
          client: ASSISTANT_CLIENT,
          ...(via.conversationId && { conversationId: via.conversationId }),
        }
      : {
          channel: "mcp",
          client: via.client ?? "",
          clientId: via.clientId ?? "",
        };
  return approvalId ? { ...base, approvalId } : base;
}
