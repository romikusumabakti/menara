import { ShieldCheck } from "lucide-react";
import { useTranslations } from "use-intl";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import type { Approval } from "@/web/api/approvals";
import { ApprovalCard } from "./approval-card";

/** Pending approvals first, then newest first. */
export function orderApprovals(approvals: Approval[]): Approval[] {
  return approvals.toSorted(
    (a, b) =>
      Number(b.status === "pending") - Number(a.status === "pending") ||
      new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}

/** The person's approvals, each decidable in place and linked to its page. */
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
      {orderApprovals(approvals).map((approval) => (
        <li key={approval.id}>
          <ApprovalCard
            approval={approval}
            href={`/approvals/${approval.id}`}
          />
        </li>
      ))}
    </ul>
  );
}
