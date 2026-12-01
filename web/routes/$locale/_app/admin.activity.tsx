import { createFileRoute } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { z } from "zod";
import { PageHeader } from "@/components/page-header";
import { ACTIVITY_AREAS } from "@/lib/activity-areas";
import {
  type ActivityFilters,
  listActivityInfiniteQuery,
} from "@/web/api/activity";
import { requireOrgRole } from "@/web/project-guard";
import { ActivityFeed } from "./-components/admin/activity-feed";
import { ActivityPending } from "./-components/admin/activity-pending";

// Invalid values are dropped, not errors: a hand-edited URL still opens.
const searchSchema = z.object({
  actor: z.uuid().optional().catch(undefined),
  area: z.enum(ACTIVITY_AREAS).optional().catch(undefined),
  from: z.iso.date().optional().catch(undefined),
  to: z.iso.date().optional().catch(undefined),
});

export const Route = createFileRoute("/$locale/_app/admin/activity")({
  validateSearch: (search): ActivityFilters => searchSchema.parse(search),
  beforeLoad: async ({ context: { queryClient } }) => {
    await requireOrgRole(queryClient, { audit: ["read"] });
  },
  loaderDeps: ({ search }) => search,
  loader: async ({ context: { queryClient }, deps }) => {
    await queryClient.ensureInfiniteQueryData(listActivityInfiniteQuery(deps));
  },
  pendingComponent: ActivityPending,
  component: ActivityPage,
});

function ActivityPage() {
  const t = useTranslations("activity");
  const filters = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <>
      <PageHeader title={t("title")} subtitle={t("subtitle")} />
      <ActivityFeed
        filters={filters}
        onFiltersChange={(next) => navigate({ search: next, replace: true })}
      />
    </>
  );
}
