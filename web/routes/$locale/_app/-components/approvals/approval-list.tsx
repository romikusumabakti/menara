import { ShieldCheck } from "lucide-react";
import { useTranslations } from "use-intl";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import type { Approval } from "@/web/api/approvals";
import { ApprovalBatch } from "./approval-batch";
import { ApprovalCard } from "./approval-card";

/** Pending approvals first, then newest first. */
export function orderApprovals(approvals: Approval[]): Approval[] {
  return approvals.toSorted(
    (a, b) =>
      Number(b.status === "pending") - Number(a.status === "pending") ||
      new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}

/**
 * The approvals in list order, a pending call joining the others of its
 * agent context (`channel:bindingKey`, one request decides them) at its
 * newest one; anything else (a grant, a decided approval) stands alone.
 */
export function groupApprovals(
  approvals: Approval[]
): { key: string; approvals: Approval[] }[] {
  const groups = new Map<string, Approval[]>();
  for (const approval of orderApprovals(approvals)) {
    const key =
      approval.kind === "call" && approval.status === "pending"
        ? `${approval.channel}:${approval.bindingKey}`
        : approval.id;
    const group = groups.get(key);
    if (group) group.push(approval);
    else groups.set(key, [approval]);
  }
  return [...groups].map(([key, grouped]) => ({ key, approvals: grouped }));
}

/**
 * The person's approvals, each decidable in place and linked to its page;
 * an agent context's pending calls decided together as one batch.
 */
export function ApprovalList({ approvals }: { approvals: Approval[] }) {
  const t = useTranslations("approvals");
  if (approvals.length === 0) {
    return (
      <Empty className="border border-dashed">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <ShieldCheck />
          </EmptyMedia>
          <EmptyTitle>{t("empty")}</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <ul className="flex max-w-3xl flex-col gap-4">
      {groupApprovals(approvals).map(({ key, approvals: grouped }) => {
        const [approval] = grouped;
        if (!approval) return null;
        return (
          <li key={key}>
            {grouped.length > 1 ? (
              <ApprovalBatch
                approvals={grouped}
                redirectPath="/approvals"
                linkCards
              />
            ) : (
              <ApprovalCard
                approval={approval}
                href={`/approvals/${approval.id}`}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}
