import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentApprovals } from "@/lib/db/schema";

/**
 * The approval an agent call consumed, as a core checks it before it lets
 * the approval stand in for what the UI asks of the person (a strong
 * sign-in, a typed confirm): the person's own, consumed row, and whether it
 * was decided with a strong sign-in. null for any other id.
 */
export async function consumedApproval(
  approvalId: string,
  userId: string
): Promise<{ strong: boolean } | null> {
  const [row] = await db
    .select({ strong: agentApprovals.strong })
    .from(agentApprovals)
    .where(
      and(
        eq(agentApprovals.id, approvalId),
        eq(agentApprovals.userId, userId),
        eq(agentApprovals.status, "consumed")
      )
    )
    .limit(1);
  return row ? { strong: row.strong } : null;
}
