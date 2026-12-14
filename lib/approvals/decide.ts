import {
  approvalAlreadyDecided,
  approvalBatchMixed,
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
import type { SettledApproval } from "@/lib/assistant/approval-turns";
import type { getServerSession } from "@/lib/auth-session";
import { assertStrongSession } from "@/lib/authz";
import { CodedHTTPException, notFound } from "@/server/errors";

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

/**
 * The person's pending approvals ("All approvals"): the owner sees them
 * opened (sealed params whole), as the batch they decide them in shows every
 * input; an impersonating admin gets the list form.
 */
export async function listPendingApprovals(
  session: Session
): Promise<ApprovalView[]> {
  await expireStaleApprovals();
  return listOpenApprovals(session.user.id, {
    opened: !session.session.impersonatedBy,
  });
}

/**
 * The opened approval's other calls waiting in the same agent context (one
 * MCP client, one Assistant chat), newest first: what the person may decide
 * with it at once. Nothing when the approval is not a pending call. The
 * owner sees them opened (sealed params whole); an impersonating admin gets
 * the list form, as for one approval.
 */
export async function listRelatedApprovals(
  session: Session,
  id: string
): Promise<ApprovalView[]> {
  await expireStaleApprovals();
  const impersonated = Boolean(session.session.impersonatedBy);
  const found = await findOwnedApproval(session.user.id, id, {
    listed: impersonated,
  });
  if (!found) notFound();
  const { view } = found;
  if (view.kind !== "call" || view.status !== "pending" || found.lapsed) {
    return [];
  }
  const open = await listOpenApprovals(session.user.id, {
    binding: { channel: view.channel, bindingKey: view.bindingKey },
    kind: "call",
    opened: !impersonated,
  });
  return open.filter((other) => other.id !== id);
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

  const status = decisionStatus(decision);
  const decided = await applyDecision(userId, id, status);
  // A chat's approval card: the answer waiting for it continues.
  await continueTurns([decided], status);
  return decided;
}

export type BatchDecision = {
  decided: ApprovalView[];
  refused: {
    id: string;
    code: string;
    params?: Record<string, string | number>;
  }[];
};

/**
 * Decides several pending calls of one agent context at once, under the
 * same rules as one: every id must be the caller's (else a 404 and nothing
 * decided), never while impersonating, one binding and calls only (a grant
 * is decided alone), and a strong sign-in when any still-pending item needs
 * one (else nothing decided). Items that lapsed or were decided meanwhile
 * are reported in `refused`; the rest are decided and audited one by one.
 */
export async function decideApprovals(
  session: Session,
  ids: string[],
  decision: "approve" | "deny"
): Promise<BatchDecision> {
  const userId = session.user.id;
  const [first] = ids;
  if (first === undefined) return { decided: [], refused: [] };
  const items: { view: ApprovalView; lapsed: boolean }[] = [];
  for (const id of ids) {
    const found = await findOwnedApproval(userId, id);
    if (!found) notFound();
    items.push(found);
  }
  if (session.session.impersonatedBy) throw approvalImpersonation(first);
  const bindings = new Set(
    items.map(({ view }) => `${view.channel}:${view.bindingKey}`)
  );
  if (bindings.size > 1 || items.some(({ view }) => view.kind !== "call")) {
    throw approvalBatchMixed();
  }
  if (
    items.some(
      ({ view, lapsed }) => view.status === "pending" && !lapsed && view.strong
    )
  ) {
    assertStrongSession(session);
  }

  const status = decisionStatus(decision);
  const result: BatchDecision = { decided: [], refused: [] };
  try {
    for (const item of items) {
      const { id } = item.view;
      try {
        await refuseUndecidable(item);
        result.decided.push(await applyDecision(userId, id, status));
      } catch (error) {
        if (!(error instanceof CodedHTTPException)) throw error;
        result.refused.push({
          id,
          code: error.code,
          ...(error.params ? { params: error.params } : {}),
        });
      }
    }
  } finally {
    // Also when an item fails midway: the chat answers already decided
    // (committed and audited) still continue.
    await continueTurns(result.decided, status);
  }
  return result;
}

function decisionStatus(decision: "approve" | "deny"): "approved" | "denied" {
  return decision === "approve" ? "approved" : "denied";
}

/**
 * Records one decision and audits it; a row decided, used or lapsed since
 * it was read is refused as such.
 */
async function applyDecision(
  userId: string,
  id: string,
  status: "approved" | "denied"
): Promise<ApprovalView> {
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
  return decided;
}

/** The decided Assistant approvals: the answers waiting for them continue. */
async function continueTurns(
  decided: ApprovalView[],
  status: "approved" | "denied"
): Promise<void> {
  const turns: SettledApproval[] = decided
    .filter((view) => view.channel === "assistant")
    .map((view) => ({
      id: view.id,
      conversationId: view.conversationId,
      status,
    }));
  if (turns.length > 0) await continueAssistantTurns(turns);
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
