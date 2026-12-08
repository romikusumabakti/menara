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
 * call consumed (and a strong read's grant, which no row records). A UI
 * call records none.
 */
export function writeViaOf(
  ctx: Pick<ActionContext, "via" | "approvalId" | "approval">
): WriteVia | undefined {
  const { via, approvalId, approval } = ctx;
  // The proof travels only with the approval it belongs to; a strong
  // read's grant, with the read (its core verifies it).
  const consumed = {
    ...(approvalId
      ? {
          approvalId,
          ...(approval?.id === approvalId && {
            approvalProof: {
              actionId: approval.actionId,
              inputHash: approval.inputHash,
            },
          }),
        }
      : {}),
    ...(via.strongReadGrant && { strongReadGrant: via.strongReadGrant }),
  };
  if (via.channel === "ui") return undefined;
  // An agent call without its client or conversation would share one
  // binding (DB client session, approvals) with others: an adapter bug.
  if (via.channel === "assistant") {
    if (!via.conversationId) {
      throw new Error("An Assistant call needs its conversationId");
    }
    const base: WriteVia = {
      channel: "assistant",
      client: ASSISTANT_CLIENT,
      conversationId: via.conversationId,
    };
    return { ...base, ...consumed };
  }
  if (!via.clientId) throw new Error("An MCP call needs its clientId");
  const base: WriteVia = {
    channel: "mcp",
    client: via.client ?? "",
    clientId: via.clientId,
  };
  return { ...base, ...consumed };
}
