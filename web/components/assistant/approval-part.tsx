import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldX } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { REFUSED_APPROVAL_PREFIX } from "@/lib/assistant/turn-approvals";
import { getApprovalQuery } from "@/web/api/approvals";
import { getConversationQuery } from "@/web/api/assistant";
import { ApprovalCard } from "@/web/routes/$locale/_app/-components/approvals/approval-card";
import type { ToolPart } from "./answer-layout";
import { toolLabel } from "./tool-label";

/** How often a pending card reads its approval again. */
const PENDING_POLL_MS = 5_000;
/** How long after an approval lapses its card reads it again (the sweep). */
const LAPSE_RECHECK_MS = 2_000;

/** The parts of an answer that carry an approval card (asked or decided). */
export function approvalPartsOf(
  parts: readonly ToolPart[] | null | undefined
): ToolPart[] {
  return (parts ?? []).filter(
    (part) =>
      part.state === "approval-requested" || part.state === "approval-responded"
  );
}

/**
 * One tool call of a chat answer waiting for (or decided by) the person:
 * the approval card of its agent_approvals record, compact, with Approve
 * and Deny in place. Deciding reads the chat again, which then follows the
 * continuation answer. A request the server refused (no record) shows its
 * coded reason instead.
 */
export function ApprovalPart({
  conversationId,
  part,
}: {
  conversationId: string;
  part: ToolPart;
}) {
  const id = part.approval?.id ?? "";
  if (id.startsWith(REFUSED_APPROVAL_PREFIX) || id === "") {
    return <RefusedRequest part={part} />;
  }
  return <ApprovalRecord conversationId={conversationId} approvalId={id} />;
}

/** Refusal codes worded without params (the rest get the generic line). */
const PLAIN_REASONS: ReadonlySet<string> = new Set([
  "approvalDenied",
  "approvalExpired",
  "approvalAlreadyUsed",
  "approvalMismatch",
  "invalidInput",
]);

function RefusedRequest({ part }: { part: ToolPart }) {
  const t = useTranslations("assistant");
  const tErrors = useTranslations("actionErrors");
  const reason = part.approval?.reason;
  return (
    <p
      data-approval-refused=""
      className="flex items-center gap-1.5 text-sm text-muted-foreground"
    >
      <ShieldX className="size-4 shrink-0 text-destructive" aria-hidden />
      <span>
        {t("approvalRefused", { tool: toolLabel(t, part.toolName) })}{" "}
        {reason && PLAIN_REASONS.has(reason) && tErrors.has(reason as never)
          ? tErrors(reason as never)
          : ""}
      </span>
    </p>
  );
}

function ApprovalRecord({
  conversationId,
  approvalId,
}: {
  conversationId: string;
  approvalId: string;
}) {
  const queryClient = useQueryClient();
  // Read again while pending: a decision made elsewhere (the approval page,
  // another tab) shows here too.
  const approval = useQuery({
    ...getApprovalQuery(approvalId),
    refetchInterval: (query) =>
      query.state.data?.status === "pending" ? PENDING_POLL_MS : false,
  }).data;
  const refresh = React.useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: getApprovalQuery(approvalId).queryKey,
    });
    void queryClient.invalidateQueries({
      queryKey: getConversationQuery(conversationId).queryKey,
    });
  }, [queryClient, approvalId, conversationId]);

  // A pending card that lapses is read again just after: reading it
  // expires it on the server, and the chat continues with the expiry.
  const pendingUntil =
    approval?.status === "pending"
      ? new Date(approval.expiresAt).getTime()
      : null;
  React.useEffect(() => {
    if (pendingUntil === null) return;
    const timer = setTimeout(
      refresh,
      Math.max(0, pendingUntil - Date.now()) + LAPSE_RECHECK_MS
    );
    return () => clearTimeout(timer);
  }, [pendingUntil, refresh]);

  // Once decided (here or elsewhere) the chat is read again: the server
  // queued the continuation, which the thread then follows.
  const status = approval?.status;
  const wasPending = React.useRef(status === "pending");
  React.useEffect(() => {
    if (status === undefined) return;
    if (wasPending.current && status !== "pending") {
      void queryClient.invalidateQueries({
        queryKey: getConversationQuery(conversationId).queryKey,
      });
    }
    wasPending.current = status === "pending";
  }, [status, queryClient, conversationId]);

  if (!approval) return null;
  return (
    <div data-approval-part={approval.status}>
      <ApprovalCard approval={approval} compact onDecided={refresh} />
    </div>
  );
}
