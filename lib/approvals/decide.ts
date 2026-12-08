import {
  approvalAlreadyDecided,
  approvalExpired,
  approvalImpersonation,
  approvalNotRevocable,
} from "@/lib/actions/errors";
import { recordActivity } from "@/lib/activity";
import {
  type ApprovalView,
  continueAssistantTurns,
  expireStaleApprovals,
  findOwnedApproval,
  listOpenApprovals,
  revokeStrongReadGrant,
  setApprovalDecision,
} from "@/lib/approvals/store";
import type { getServerSession } from "@/lib/auth-session";
import { assertStrongSession } from "@/lib/authz";
import { notFound } from "@/server/errors";

// The person's side of an approval (spec Goal 3): only its owner sees or
// decides it (anyone else gets a 404, as for any row they may not see), in
// their own session (never an admin impersonating them), once, within its
// lifetime; a `strong` approval needs a strong sign-in at decision time.
// An active strong-read grant can be revoked by its owner at any time (any
// sign-in: it only takes access away). Agents have no way here: these take
// the browser session.

type Session = NonNullable<Awaited<ReturnType<typeof getServerSession>>>;

export async function getApprovalFor(
  session: Session,
  id: string
): Promise<ApprovalView> {
  await expireStaleApprovals();
  // An admin impersonating the owner is not the owner: they get the list
  // form, the sealed params (a command, a file's content) left out.
  const found = await findOwnedApproval(session.user.id, id, {
    listed: Boolean(session.session.impersonatedBy),
  });
  if (!found) notFound();
  return found.view;
}

export async function listPendingApprovals(
  session: Session
): Promise<ApprovalView[]> {
  await expireStaleApprovals();
  return listOpenApprovals(session.user.id);
}

export async function decideApproval(
  session: Session,
  id: string,
  decision: "approve" | "deny"
): Promise<ApprovalView> {
  const userId = session.user.id;
  const found = await findOwnedApproval(userId, id);
  if (!found) notFound();
  if (session.session.impersonatedBy) throw approvalImpersonation(id);
  await refuseUndecidable(found);
  // A weak session leaves the approval pending: the person signs in
  // strongly and decides again.
  if (found.view.strong) assertStrongSession(session);

  const status = decision === "approve" ? "approved" : "denied";
  const decided = await setApprovalDecision(id, userId, status);
  if (!decided) {
    // Decided, used or lapsed since it was read.
    const again = await findOwnedApproval(userId, id);
    if (!again) notFound();
    await refuseUndecidable(again);
    throw approvalAlreadyDecided(id);
  }
  await recordActivity({
    actorId: userId,
    action: `approval.${status}`,
    entityType: "approval",
    entityId: id,
    data: {
      action: decided.actionId,
      channel: decided.channel,
      client: decided.clientName ?? "",
    },
  });
  // A chat's approval card: the answer waiting for it continues.
  if (decided.channel === "assistant") {
    await continueAssistantTurns([
      { id, conversationId: decided.conversationId, status },
    ]);
  }
  return decided;
}

async function refuseUndecidable(found: {
  view: ApprovalView;
  lapsed: boolean;
}): Promise<void> {
  const { id, status } = found.view;
  if (status === "expired" || (status === "pending" && found.lapsed)) {
    await expireStaleApprovals();
    throw approvalExpired(id);
  }
  if (status !== "pending") throw approvalAlreadyDecided(id);
}

/**
 * Ends the owner's active strong-read grant at once: the agent's next
 * strong read asks for a new one. Anything else (a call's approval, a grant
 * that is pending, denied, lapsed or revoked) is not revocable.
 */
export async function revokeApproval(
  session: Session,
  id: string
): Promise<ApprovalView> {
  const userId = session.user.id;
  await expireStaleApprovals();
  const found = await findOwnedApproval(userId, id);
  if (!found) notFound();
  if (session.session.impersonatedBy) throw approvalImpersonation(id);
  const revoked = await revokeStrongReadGrant(id, userId);
  if (!revoked) throw approvalNotRevocable(id);
  await recordActivity({
    actorId: userId,
    action: "approval.revoked",
    entityType: "approval",
    entityId: id,
    data: {
      action: revoked.actionId,
      channel: revoked.channel,
      client: revoked.clientName ?? "",
    },
  });
  return revoked;
}
