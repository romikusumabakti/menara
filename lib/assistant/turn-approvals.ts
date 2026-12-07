import type { ModelMessage, ToolApprovalResponse } from "ai";

// The Assistant's approval round-trip across the worker queue (spec Goal 3).
// A turn whose model calls an action that needs the person's approval ends
// `awaiting_approval`, keeping what it produced after the question (the
// model messages, tool inputs and results included) and one entry per
// approval it asked for. Once every approval is decided (approved, denied,
// or expired), a continuation answer is queued with the same state, each
// approval's decision set: it replays the messages, answers each request
// with the AI SDK's tool-approval-response, and the SDK runs the approved
// calls (consuming their approvals) or sends the model a denied result.

/** A refused request (no approval row) is keyed by its tool call. */
export const REFUSED_APPROVAL_PREFIX = "refused:";

export type TurnApproval = {
  /**
   * The agent_approvals row the request opened; for a request the runner
   * refused (no row), REFUSED_APPROVAL_PREFIX + the tool call id.
   */
  approvalId: string;
  toolCallId: string;
  /** The tool name the model called. */
  toolName: string;
  /** The model's input, as it called the tool. */
  input: unknown;
  /** Unset while the person has not decided; `reason` is a refusal code. */
  decision?: { approved: boolean; reason?: string };
};

/** What a turn awaiting approval keeps, and what its continuation replays. */
export type PendingTurn = {
  /** Every model message after the question, oldest first. */
  messages: ModelMessage[];
  approvals: TurnApproval[];
  /** Tools find_actions activated so far (they stay active). */
  activeTools: string[];
};

/** The reason a decision sends the model (a code, never prose). */
export const DENIED_REASON = "approvalDenied";
export const EXPIRED_REASON = "approvalExpired";

/** Every approval of the turn has its decision. */
export function allDecided(turn: PendingTurn): boolean {
  return turn.approvals.every((approval) => approval.decision !== undefined);
}

/**
 * The messages a continuation sends after the question: the pending turn's,
 * then the tool-approval-response of each request, in the last tool
 * message (the SDK reads approvals from the last message only).
 */
export function continuationMessages(turn: PendingTurn): ModelMessage[] {
  const responses: ToolApprovalResponse[] = turn.approvals.map((approval) => ({
    type: "tool-approval-response",
    approvalId: approval.approvalId,
    approved: approval.decision?.approved === true,
    ...(approval.decision?.reason !== undefined && {
      reason: approval.decision.reason,
    }),
  }));
  const messages = structuredClone(turn.messages);
  const last = messages.at(-1);
  if (last?.role === "tool") {
    last.content = [...last.content, ...responses];
  } else {
    messages.push({ role: "tool", content: responses });
  }
  return messages;
}

/**
 * The response messages of a turn with the SDK's approval ids replaced by
 * the turn's own (the agent_approvals ids), so the responses match.
 */
export function withApprovalIds(
  messages: ModelMessage[],
  ids: ReadonlyMap<string, string>
): ModelMessage[] {
  return messages.map((message) => {
    if (message.role !== "assistant" || typeof message.content === "string") {
      return message;
    }
    return {
      ...message,
      content: message.content.map((part) =>
        part.type === "tool-approval-request"
          ? { ...part, approvalId: ids.get(part.approvalId) ?? part.approvalId }
          : part
      ),
    };
  });
}
