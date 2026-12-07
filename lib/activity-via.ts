import type { WriteVia } from "@/lib/activity";

// The flat keys a write's activity row records for the channel it came
// through (lib/activity WriteVia): `viaChannel` (mcp or assistant),
// `viaClient`, the name the feed shows as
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
