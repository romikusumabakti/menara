import { and, eq, gt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentApprovals } from "@/lib/db/schema";

/**
 * How long after its consume an approval still proves its call to a core:
 * the call runs right after the runner consumed it.
 */
export const APPROVAL_PROOF_WINDOW_MS = 5 * 60 * 1000;
const WINDOW = sql.raw(`interval '${APPROVAL_PROOF_WINDOW_MS / 1000} seconds'`);

/**
 * The approval a call consumed, as the agent runner hands it to the core
 * (ActionContext.approval, WriteVia.approvalId + approvalProof): its id, and
 * the action and canonical input hash of the call it was consumed for.
 */
export type ApprovalProof = { id: string; actionId: string; inputHash: string };

/**
 * Verifies the proof before a core lets the approval stand in for what the
 * UI asks of the person (a strong sign-in, a typed confirm): the person's own
 * row, consumed within the proof window, for exactly this action and input.
 * Whether it was decided with a strong sign-in; null for anything else.
 */
export async function consumedApproval(
  proof: ApprovalProof,
  userId: string
): Promise<{ strong: boolean } | null> {
  const [row] = await db
    .select({ strong: agentApprovals.strong })
    .from(agentApprovals)
    .where(
      and(
        eq(agentApprovals.id, proof.id),
        eq(agentApprovals.userId, userId),
        eq(agentApprovals.status, "consumed"),
        eq(agentApprovals.actionId, proof.actionId),
        eq(agentApprovals.inputHash, proof.inputHash),
        gt(agentApprovals.consumedAt, sql`now() - ${WINDOW}`)
      )
    )
    .limit(1);
  return row ? { strong: row.strong } : null;
}
