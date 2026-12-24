import type { ModelMessage, ToolApprovalResponse } from "ai";
import { referencedToolName } from "./providers";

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
  /**
   * Every message after the question, oldest first: what a retry kept of the
   * answer before (none in a turn an older release stored), then the model's.
   */
  messages: ModelMessage[];
  approvals: TurnApproval[];
  /** Tools find_actions activated so far (they stay active). */
  activeTools: string[];
  /**
   * The turn sent every tool it found deferred, so its messages hold the
   * references that load them. Absent otherwise (a provider that does not
   * defer tools, or a turn an older release stored): a continuation that
   * defers tools then sends loaded the found ones no message refers to.
   */
  deferredTools?: true;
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

/** What find_actions answers when it names tools instead of referring to them. */
export function foundToolNames(names: string[]) {
  return { type: "text" as const, value: JSON.stringify({ actions: names }) };
}

/** The tools these messages refer to, which a request must send deferred. */
export function referencedTools(messages: ModelMessage[]): Set<string> {
  const names = new Set<string>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result" || part.output.type !== "content") {
        continue;
      }
      for (const item of part.output.value) {
        const name = referencedToolName(item);
        if (name !== null) names.add(name);
      }
    }
  }
  return names;
}

/**
 * A pending turn's messages with find_actions' tool references fitted to
 * the continuation's request: without the tools no longer offered (the API
 * refuses a reference to an undeclared tool), or as names for a provider
 * that does not defer tools. Everything else stays as stored.
 */
export function adaptFoundTools(
  messages: ModelMessage[],
  options: { deferTools: boolean; offered: (name: string) => boolean }
): ModelMessage[] {
  return messages.map((message) => {
    if (message.role !== "tool") return message;
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== "tool-result" || part.output.type !== "content") {
          return part;
        }
        const references = part.output.value.flatMap((item) => {
          const name = referencedToolName(item);
          return name === null ? [] : [{ item, name }];
        });
        if (references.length === 0) return part;
        const kept = references.filter(({ name }) => options.offered(name));
        return {
          ...part,
          output:
            options.deferTools && kept.length > 0
              ? { ...part.output, value: kept.map(({ item }) => item) }
              : foundToolNames(kept.map(({ name }) => name)),
        };
      }),
    };
  });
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
