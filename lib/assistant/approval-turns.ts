import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { assistantConversations, assistantMessages } from "@/lib/db/schema";
import { errorSummary } from "@/lib/error-summary";
import {
  allDecided,
  DENIED_REASON,
  EXPIRED_REASON,
  type PendingTurn,
  type TurnApproval,
} from "./turn-approvals";
import type { AssistantPart } from "./turn-parts";

// The decision side of the Assistant's approval round-trip (spec Goal 3):
// when the person approves or denies a chat's approval card (or it
// expires), the answer awaiting it records the decision; once every
// approval it asked for is decided, it ends (done, its text and cards
// stay) and a continuation answer is queued after it with the decisions
// (lib/assistant/run-turn replays it). An answer the chat moved past (a
// newer question or answer) is ended without a continuation.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type SettledApproval = {
  id: string;
  conversationId: string | null;
  status: "approved" | "denied" | "expired";
};

function decisionOf(
  status: SettledApproval["status"]
): NonNullable<TurnApproval["decision"]> {
  switch (status) {
    case "approved":
      return { approved: true };
    case "denied":
      return { approved: false, reason: DENIED_REASON };
    case "expired":
      return { approved: false, reason: EXPIRED_REASON };
  }
}

/**
 * The pending turn with the approval's decision recorded: approved, or
 * denied with the reason the model is sent (approvalDenied or
 * approvalExpired). A decision already recorded stays.
 */
export function withDecision(
  turn: PendingTurn,
  approvalId: string,
  status: SettledApproval["status"]
): PendingTurn {
  const decision = decisionOf(status);
  return {
    ...turn,
    approvals: turn.approvals.map((a) =>
      a.approvalId === approvalId && !a.decision ? { ...a, decision } : a
    ),
  };
}

/** The answer's approval cards, each showing its decision. */
function partsWithDecisions(
  parts: AssistantPart[] | null,
  turn: PendingTurn
): AssistantPart[] | null {
  if (!parts) return parts;
  const byId = new Map(turn.approvals.map((a) => [a.approvalId, a]));
  return parts.map((part) => {
    if (part.type !== "dynamic-tool" || part.state !== "approval-requested") {
      return part;
    }
    const decision = byId.get(part.approval.id)?.decision;
    if (!decision) return part;
    return {
      type: "dynamic-tool",
      toolName: part.toolName,
      toolCallId: part.toolCallId,
      state: "approval-responded",
      input: part.input,
      approval: {
        id: part.approval.id,
        approved: decision.approved,
        ...(decision.reason !== undefined && { reason: decision.reason }),
      },
    };
  });
}

/**
 * Locks the chat, then reads its answers awaiting approval (the chat row
 * first, as every other turn write does, so a new question cannot slip in).
 */
async function lockAwaiting(tx: Tx, conversationId: string) {
  const [conversation] = await tx
    .select({ id: assistantConversations.id })
    .from(assistantConversations)
    .where(eq(assistantConversations.id, conversationId))
    .for("update");
  if (!conversation) return [];
  return tx
    .select({
      id: assistantMessages.id,
      parts: assistantMessages.parts,
      pendingTurn: assistantMessages.pendingTurn,
    })
    .from(assistantMessages)
    .where(
      and(
        eq(assistantMessages.conversationId, conversationId),
        eq(assistantMessages.status, "awaiting_approval")
      )
    );
}

/**
 * Writes the awaiting answer's state; once every approval is decided it
 * ends and, unless the chat moved past it, a continuation is inserted
 * after it. The continuation's id, or null.
 */
async function advance(
  tx: Tx,
  conversationId: string,
  row: { id: string; parts: AssistantPart[] | null },
  turn: PendingTurn
): Promise<string | null> {
  const parts = partsWithDecisions(row.parts, turn);
  if (!allDecided(turn)) {
    await tx
      .update(assistantMessages)
      .set({ pendingTurn: turn, parts })
      .where(eq(assistantMessages.id, row.id));
    return null;
  }
  const now = new Date();
  await tx
    .update(assistantMessages)
    .set({ status: "done", pendingTurn: null, parts, finishedAt: now })
    .where(eq(assistantMessages.id, row.id));
  const [latest] = await tx
    .select({ id: assistantMessages.id })
    .from(assistantMessages)
    .where(eq(assistantMessages.conversationId, conversationId))
    .orderBy(desc(assistantMessages.id))
    .limit(1);
  if (latest?.id !== row.id) return null;
  const [continuation] = await tx
    .insert(assistantMessages)
    .values({
      conversationId,
      role: "assistant",
      status: "queued",
      continuation: turn,
    })
    .returning({ id: assistantMessages.id });
  if (!continuation) throw new Error("message insert returned no row");
  await tx
    .update(assistantConversations)
    .set({ updatedAt: now })
    .where(eq(assistantConversations.id, conversationId));
  return continuation.id;
}

/** Queues the continuation turn; a failure is logged (the boot sweep ends it). */
async function enqueue(messageId: string | null): Promise<void> {
  if (!messageId) return;
  try {
    // Imported on use: the queue module imports the turn runner.
    const { enqueueAssistantTurn } = await import("./queue");
    await enqueueAssistantTurn(messageId);
  } catch (error) {
    console.error(
      `[assistant] could not queue the continuation ${messageId}: ${errorSummary(error)}`
    );
  }
}

/**
 * The person decided an Assistant approval (or it expired): its awaiting
 * answer records the decision, and continues once all are decided. A no-op
 * for an approval no awaiting answer asked for.
 */
export async function settleAssistantApproval(
  approval: SettledApproval
): Promise<void> {
  const { conversationId } = approval;
  if (!conversationId) return;
  const queued = await db.transaction(async (tx) => {
    const rows = await lockAwaiting(tx, conversationId);
    const row = rows.find((r) =>
      r.pendingTurn?.approvals.some((a) => a.approvalId === approval.id)
    );
    if (!row?.pendingTurn) return null;
    return advance(
      tx,
      conversationId,
      row,
      withDecision(row.pendingTurn, approval.id, approval.status)
    );
  });
  await enqueue(queued);
}

/**
 * An answer that ended awaiting approvals already all decided (every
 * request was refused): continued at once.
 */
export async function queueDecidedContinuation(
  messageId: string
): Promise<void> {
  const [message] = await db
    .select({ conversationId: assistantMessages.conversationId })
    .from(assistantMessages)
    .where(eq(assistantMessages.id, messageId))
    .limit(1);
  if (!message) return;
  const { conversationId } = message;
  const queued = await db.transaction(async (tx) => {
    const rows = await lockAwaiting(tx, conversationId);
    const row = rows.find((r) => r.id === messageId);
    if (!row?.pendingTurn || !allDecided(row.pendingTurn)) return null;
    return advance(tx, conversationId, row, row.pendingTurn);
  });
  await enqueue(queued);
}

/** Settles each approval and logs (never throws): a decision stands alone. */
export async function settleAssistantApprovals(
  approvals: readonly SettledApproval[]
): Promise<void> {
  for (const approval of approvals) {
    try {
      await settleAssistantApproval(approval);
    } catch (error) {
      console.error(
        `[assistant] could not continue after approval ${approval.id}: ${errorSummary(error)}`
      );
    }
  }
}
