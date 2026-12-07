import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { PageHeader } from "@/components/page-header";
import { PageHeaderSkeleton } from "@/components/skeletons/page-header-skeleton";
import { listPendingApprovalsQuery } from "@/web/api/approvals";
import { loaderQuery } from "@/web/query-client";
import { ApprovalList } from "./-components/approvals/approval-list";

// The person's agent calls waiting for their approval (Ruling 7: pending
// only); each is decidable in place.
export const Route = createFileRoute("/$locale/_app/approvals/")({
  loader: async ({ context: { queryClient } }) => {
    await loaderQuery(queryClient, listPendingApprovalsQuery());
  },
  pendingComponent: () => <PageHeaderSkeleton withAction={false} />,
  component: ApprovalsPage,
});

function ApprovalsPage() {
  const t = useTranslations("approvals");
  const approvals = useSuspenseQuery(listPendingApprovalsQuery()).data;
  return (
    <>
      <PageHeader title={t("title")} subtitle={t("subtitle")} />
      <ApprovalList approvals={approvals} />
    </>
  );
}
