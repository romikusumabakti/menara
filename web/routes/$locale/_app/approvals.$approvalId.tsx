import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { PageHeader } from "@/components/page-header";
import { PageHeaderSkeleton } from "@/components/skeletons/page-header-skeleton";
import { Button } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";
import { uuidSchema } from "@/lib/validation";
import { getApprovalQuery } from "@/web/api/approvals";
import { orNotFound } from "@/web/project-guard";
import { ApprovalCard } from "./-components/approvals/approval-card";

// One approval, where an agent's link and the notification lead. The API
// answers 404 for an unknown id and for someone else's approval.
export const Route = createFileRoute("/$locale/_app/approvals/$approvalId")({
  beforeLoad: ({ params: { approvalId } }) => {
    if (!uuidSchema.safeParse(approvalId).success) throw notFound();
  },
  loader: async ({ params: { approvalId }, context: { queryClient } }) => {
    await orNotFound(queryClient.query(getApprovalQuery(approvalId)));
  },
  pendingComponent: () => <PageHeaderSkeleton withAction={false} />,
  component: ApprovalPage,
});

function ApprovalPage() {
  const t = useTranslations("approvals");
  const { approvalId } = Route.useParams();
  const approval = useSuspenseQuery(getApprovalQuery(approvalId)).data;
  return (
    <>
      <PageHeader
        title={t("pageTitle")}
        action={
          <Button
            variant="outline"
            nativeButton={false}
            render={<Link href="/approvals" />}
          >
            {t("allApprovals")}
          </Button>
        }
      />
      <div className="max-w-3xl">
        <ApprovalCard approval={approval} />
      </div>
    </>
  );
}
