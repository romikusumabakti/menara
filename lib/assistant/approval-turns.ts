import { and, asc, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { lapseApprovals } from "@/lib/approvals/store";
import { db } from "@/lib/db";
import {
  agentApprovals,
  assistantConversations,
  assistantMessages,
} from "@/lib/db/schema";
import { errorSummary } from "@/lib/error-summary";
import { failQueuedMessage } from "./conversation-store";
import {
  allDecided,
  DENIED_REASON,
  EXPIRED_REASON,
  type PendingTurn,
  REFUSED_APPROVAL_PREFIX,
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
    )
    .orderBy(asc(assistantMessages.id));
}

/** The chat's latest message (uuidv7 ids sort by creation). */
async function latestMessageId(
  tx: Tx,
  conversationId: string
): Promise<string | undefined> {
  const [latest] = await tx
    .select({ id: assistantMessages.id })
    .from(assistantMessages)
    .where(eq(assistantMessages.conversationId, conversationId))
    .orderBy(desc(assistantMessages.id))
    .limit(1);
  return latest?.id;
}

/**
 * Writes an awaiting answer's state. An answer the chat moved past (any
 * later message) ends done at once, its cards showing what is decided,
 * without a continuation. The latest one, once every approval is decided,
 * ends done and a continuation is inserted after it. The continuation's
 * id, or null.
 */
async function advance(
  tx: Tx,
  conversationId: string,
  row: { id: string; parts: AssistantPart[] | null },
  turn: PendingTurn
): Promise<string | null> {
  const parts = partsWithDecisions(row.parts, turn);
  const superseded = (await latestMessageId(tx, conversationId)) !== row.id;
  if (!superseded && !allDecided(turn)) {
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
  if (superseded) return null;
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

/**
 * Queues the continuation turn. When it cannot be queued it fails
 * (assistant.unavailable), as a send does, so the chat takes a new question.
 */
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
    await failQueuedMessage(messageId, "assistant.unavailable");
  }
}

/**
 * Ends answers still awaiting approval failed (assistant.failed), their
 * pending turn dropped: what a settle that failed leaves behind would
 * otherwise wait forever.
 */
async function abandon(where: SQL | undefined): Promise<void> {
  await db
    .update(assistantMessages)
    .set({
      status: "failed",
      errorCode: "assistant.failed",
      pendingTurn: null,
      finishedAt: new Date(),
    })
    .where(and(eq(assistantMessages.status, "awaiting_approval"), where));
}

/** The awaiting answers of the chat that asked for this approval. */
const holding = (approval: SettledApproval & { conversationId: string }) =>
  and(
    eq(assistantMessages.conversationId, approval.conversationId),
    sql`${assistantMessages.pendingTurn} -> 'approvals' @> ${JSON.stringify([
      { approvalId: approval.id },
    ])}::text::jsonb`
  );

/**
 * The person decided an Assistant approval (or it expired): every awaiting
 * answer that asked for it records the decision, oldest first (a repeated
 * call reuses the open approval, so two may hold it). Only the chat's
 * latest answer continues, once all its approvals are decided. A no-op for
 * an approval no awaiting answer asked for.
 */
export async function settleAssistantApproval(
  approval: SettledApproval
): Promise<void> {
  const { conversationId } = approval;
  if (!conversationId) return;
  const queued = await db.transaction(async (tx) => {
    let continuation: string | null = null;
    for (const row of await lockAwaiting(tx, conversationId)) {
      if (!row.pendingTurn?.approvals.some((a) => a.approvalId === approval.id))
        continue;
      continuation ??= await advance(
        tx,
        conversationId,
        row,
        withDecision(row.pendingTurn, approval.id, approval.status)
      );
    }
    return continuation;
  });
  await enqueue(queued);
}

const SETTLED_STATUSES: ReadonlySet<string> = new Set([
  "approved",
  "denied",
  "expired",
]);

/**
 * An answer that just ended awaiting approval: the approvals decided while
 * it still streamed (that decision found no awaiting answer), and requests
 * refused at once, are applied now; it continues if all are decided. Never
 * throws: a failure ends the answer failed (logged).
 */
export async function settleDecidedApprovals(messageId: string): Promise<void> {
  try {
    const [message] = await db
      .select({ conversationId: assistantMessages.conversationId })
      .from(assistantMessages)
      .where(eq(assistantMessages.id, messageId))
      .limit(1);
    if (!message) return;
    const { conversationId } = message;
    const queued = await db.transaction(async (tx) => {
      const row = (await lockAwaiting(tx, conversationId)).find(
        (r) => r.id === messageId
      );
      if (!row?.pendingTurn) return null;
      const ids = row.pendingTurn.approvals
        .map((a) => a.approvalId)
        .filter((id) => !id.startsWith(REFUSED_APPROVAL_PREFIX));
      const decided =
        ids.length === 0
          ? []
          : await tx
              .select({ id: agentApprovals.id, status: agentApprovals.status })
              .from(agentApprovals)
              .where(inArray(agentApprovals.id, ids));
      let turn = row.pendingTurn;
      for (const { id, status } of decided) {
        if (SETTLED_STATUSES.has(status)) {
          turn = withDecision(turn, id, status as SettledApproval["status"]);
        }
      }
      if (turn === row.pendingTurn && !allDecided(turn)) return null;
      return advance(tx, conversationId, row, turn);
    });
    await enqueue(queued);
  } catch (error) {
    console.error(
      `[assistant] could not settle the approvals of ${messageId}: ${errorSummary(error)}`
    );
    await abandon(eq(assistantMessages.id, messageId)).catch(() => {});
  }
}

/**
 * Settles each approval (never throws): a decision stands alone. A settle
 * that fails ends the answers awaiting it failed (logged).
 */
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
      const { conversationId } = approval;
      if (!conversationId) continue;
      await abandon(holding({ ...approval, conversationId })).catch(
        (cleanup: unknown) => {
          console.error(
            `[assistant] could not end the answers awaiting ${approval.id}: ${errorSummary(cleanup)}`
          );
        }
      );
    }
  }
}

/**
 * The undecided approvals (not refused at once) the chat's awaiting
 * answers still wait for: all but the latest answer's, or with
 * `includeLatest` the latest's too (a retry or edit deletes it). Never
 * throws: [] on a failure (logged).
 */
export async function awaitedApprovalIds(
  conversationId: string,
  { includeLatest = false }: { includeLatest?: boolean } = {}
): Promise<string[]> {
  try {
    const [latest] = await db
      .select({ id: assistantMessages.id })
      .from(assistantMessages)
      .where(eq(assistantMessages.conversationId, conversationId))
      .orderBy(desc(assistantMessages.id))
      .limit(1);
    const rows = await db
      .select({
        id: assistantMessages.id,
        pendingTurn: assistantMessages.pendingTurn,
      })
      .from(assistantMessages)
      .where(
        and(
          eq(assistantMessages.conversationId, conversationId),
          eq(assistantMessages.status, "awaiting_approval")
        )
      );
    const ids = rows
      .filter((row) => includeLatest || row.id !== latest?.id)
      .flatMap((row) => row.pendingTurn?.approvals ?? [])
      .filter(
        (a) => !a.decision && !a.approvalId.startsWith(REFUSED_APPROVAL_PREFIX)
      )
      .map((a) => a.approvalId);
    return [...new Set(ids)];
  } catch (error) {
    console.error(
      `[assistant] could not read the awaited approvals of ${conversationId}: ${errorSummary(error)}`
    );
    return [];
  }
}

/**
 * A new question, retry or edit supersedes the answers before it: the
 * approvals they still wait for lapse now instead of lingering in the
 * person's list until they expire. `awaited` is what a retry or edit read
 * before it deleted the answer (awaitedApprovalIds with includeLatest).
 * Never throws (logged).
 */
export async function lapseSupersededApprovals(
  conversationId: string,
  userId: string,
  awaited?: string[]
): Promise<void> {
  try {
    await lapseApprovals(
      userId,
      awaited ?? (await awaitedApprovalIds(conversationId))
    );
  } catch (error) {
    console.error(
      `[assistant] could not lapse the superseded approvals of ${conversationId}: ${errorSummary(error)}`
    );
  }
}
