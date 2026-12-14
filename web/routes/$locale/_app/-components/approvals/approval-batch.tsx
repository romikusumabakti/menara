import { useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { toast } from "sonner";
import { useNow, useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";
import { isStrongSignIn, STRONG_SIGN_IN_CODE } from "@/lib/sign-in-method";
import {
  type Approval,
  type DecideApprovalsResult,
  decideApprovals,
} from "@/web/api/approvals";
import { useMe } from "@/web/api/session";
import { ApprovalCard, StrongSignInGuidance } from "./approval-card";

// Several pending calls of one agent context, decided in one request (spec
// 2026-12-14 approval batch): every pending, unexpired call is shown and
// selected by default, and Approve N / Deny N decide the selection. A call
// whose sealed params this view does not carry (`summary.hidden`) stays
// visible but cannot be selected: the person opens it to read them first.
// While a selected call needs a strong sign-in on a weak session, the strong
// sign-in guidance stands in for Approve N (the server refuses it anyway).

const TICK_MS = 1000;

export type ApprovalBatchProps = {
  approvals: Approval[];
  /** Where signing in again comes back to (the approval's page). */
  redirectPath: string;
  /** The chat's smaller cards. */
  compact?: boolean;
};

/** What a batch decision came to, once its toast is shown. */
export type BatchDecisionOutcome = "decided" | "strongSignIn" | "failed";

/**
 * Words a batch decision's result: a toast with how many were decided (and
 * how many lapsed or were decided meanwhile), or the refusal's coded reason.
 * A `strong_sign_in_required` refusal gets no toast: the caller shows the
 * strong sign-in guidance instead.
 */
export function useAnnounceBatchDecision() {
  const t = useTranslations("approvals");
  const tErrors = useTranslations("actionErrors");
  return React.useCallback(
    (
      decision: "approve" | "deny",
      response: DecideApprovalsResult
    ): BatchDecisionOutcome => {
      if (response.success) {
        const { decided, refused } = response.result;
        const done =
          decision === "deny"
            ? t("batch.denied", { count: decided.length })
            : t("batch.approved", { count: decided.length });
        toast.success(
          refused.length > 0
            ? `${done}. ${t("batch.someRefused", { count: refused.length })}`
            : done
        );
        return "decided";
      }
      if (response.code === STRONG_SIGN_IN_CODE) return "strongSignIn";
      toast.error(
        response.code && tErrors.has(response.code as never)
          ? tErrors(response.code as never, response.params as never)
          : response.message || t("decideFailed")
      );
      return "failed";
    },
    [t, tErrors]
  );
}

export function ApprovalBatch({
  approvals,
  redirectPath,
  compact = false,
}: ApprovalBatchProps) {
  const t = useTranslations("approvals");
  const announce = useAnnounceBatchDecision();
  const me = useMe();
  const queryClient = useQueryClient();
  const now = useNow({ updateInterval: TICK_MS });
  const [busy, setBusy] = React.useState(false);
  const [strongRefused, setStrongRefused] = React.useState(false);
  // Deselected ids, so a call that arrives later is selected by default.
  const [unselected, setUnselected] = React.useState<ReadonlySet<string>>(
    () => new Set()
  );

  const items = approvals.filter(
    (approval) =>
      approval.status === "pending" &&
      new Date(approval.expiresAt).getTime() > now.getTime()
  );
  const sealed = (approval: Approval) =>
    (approval.summary.hidden ?? []).length > 0;
  const selectable = items.filter((approval) => !sealed(approval));
  const selected = selectable.filter(
    (approval) => !unselected.has(approval.id)
  );
  const count = selected.length;
  const needsStrongSignIn =
    strongRefused ||
    (selected.some((approval) => approval.strong) &&
      !isStrongSignIn(me?.session.signInMethod));
  const [first] = items;
  const client = first
    ? t("requestedBy", {
        channel: first.channel,
        client: first.clientName ?? "",
      })
    : "";

  function toggle(id: string, checked: boolean) {
    setUnselected((current) => {
      const next = new Set(current);
      if (checked) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function decide(decision: "approve" | "deny") {
    setBusy(true);
    try {
      const response = await decideApprovals(
        selected.map((approval) => approval.id),
        decision
      );
      const outcome = announce(decision, response);
      if (outcome === "decided") {
        await queryClient.invalidateQueries({ queryKey: ["approvals"] });
      } else if (outcome === "strongSignIn") {
        setStrongRefused(true);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3">
        <h2 className="text-base font-medium text-balance">
          {t("batch.title", { count: items.length, client })}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => setUnselected(new Set())}
          >
            {t("batch.selectAll")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() =>
              setUnselected(new Set(selectable.map((approval) => approval.id)))
            }
          >
            {t("batch.clear")}
          </Button>
          <div className="ms-auto flex flex-wrap gap-2">
            <Button
              variant="outline"
              size={compact ? "sm" : "default"}
              disabled={busy || count === 0}
              onClick={() => decide("deny")}
            >
              {t("batch.deny", { count })}
            </Button>
            {needsStrongSignIn ? null : (
              <Button
                size={compact ? "sm" : "default"}
                disabled={busy || count === 0}
                onClick={() => decide("approve")}
              >
                {t("batch.approve", { count })}
              </Button>
            )}
          </div>
        </div>
        {needsStrongSignIn ? (
          <StrongSignInGuidance redirectPath={redirectPath} />
        ) : null}
      </div>
      <ul className="flex flex-col gap-3">
        {items.map((approval) => {
          const isSealed = sealed(approval);
          return (
            <li
              key={approval.id}
              data-approval-id={approval.id}
              className="flex flex-col gap-1.5"
            >
              <ApprovalCard
                approval={approval}
                compact={compact}
                selection={{
                  checked: !isSealed && !unselected.has(approval.id),
                  onCheckedChange: (checked) => toggle(approval.id, checked),
                  disabled: busy || isSealed,
                }}
              />
              {isSealed ? (
                <Link
                  href={`/approvals/${approval.id}`}
                  className="self-end text-sm text-muted-foreground hover:underline"
                >
                  {t("batch.sealedNotSelectable")}
                </Link>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
