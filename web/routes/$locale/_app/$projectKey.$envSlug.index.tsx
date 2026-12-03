import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Suspense } from "react";
import { useTranslations } from "use-intl";
import { DiskBanner } from "@/components/disk-banner";
import { EnvironmentUrlButton } from "@/components/nav/environment-url";
import { PageHeader } from "@/components/page-header";
import { useProjectName } from "@/hooks/use-project-name";
import { stripProjectPrefix } from "@/lib/nav-path";
import {
  getEnvironmentByIdQuery,
  getEnvironmentRunningQuery,
} from "@/web/api/environments";
import {
  getEnvironmentKpisQuery,
  getEnvironmentRunsQuery,
} from "@/web/api/runs";
import { loaderQuery } from "@/web/query-client";
import {
  DashboardKpis,
  DashboardKpisSkeleton,
} from "./-components/env/dashboard-kpis";
import { DeployLockBadge } from "./-components/env/deploys/deploy-lock";
import { EnvironmentStack } from "./-components/env/environment-stack";
import {
  RecentActivity,
  RecentActivitySkeleton,
} from "./-components/env/recent-activity";
import {
  RunningCard,
  RunningCardSkeleton,
} from "./-components/env/running-card";
import { DashboardPending } from "./-components/env/skeletons";

export const Route = createFileRoute("/$locale/_app/$projectKey/$envSlug/")({
  loader: async ({ context: { queryClient, environmentId } }) => {
    // The KPIs and recent activity streamed behind Suspense: start them, but
    // let the page paint on the environment alone.
    void queryClient.prefetchQuery(getEnvironmentKpisQuery(environmentId));
    void queryClient.prefetchQuery(getEnvironmentRunsQuery(environmentId));
    void queryClient.prefetchQuery(getEnvironmentRunningQuery(environmentId));
    await loaderQuery(queryClient, getEnvironmentByIdQuery(environmentId));
  },
  pendingComponent: DashboardPending,
  component: DashboardPage,
});

function DashboardPage() {
  const { projectKey, envSlug } = Route.useParams();
  const { environmentId } = Route.useRouteContext();
  const t = useTranslations("dashboard");
  const tCommon = useTranslations("common");
  const environment = useSuspenseQuery(
    getEnvironmentByIdQuery(environmentId)
  ).data;
  const envPath = `/${projectKey}/${envSlug}`;
  const projectName = useProjectName(environment?.projectId ?? "");

  if (!environment) {
    return <p>{tCommon("environmentNotFound")}</p>;
  }

  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle", {
          name: stripProjectPrefix(environment.name, projectName),
        })}
        action={
          <div className="flex items-center gap-2">
            <DeployLockBadge environmentId={environmentId} />
            <EnvironmentUrlButton url={environment.url} label={t("openApp")} />
          </div>
        }
      />
      <DiskBanner servers={environment.services.map((s) => s.server)} />
      <Suspense fallback={<DashboardKpisSkeleton />}>
        <DashboardKpis environmentId={environmentId} />
      </Suspense>
      <Suspense fallback={<RunningCardSkeleton />}>
        <RunningCard environmentId={environmentId} />
      </Suspense>
      <EnvironmentStack environment={environment} envPath={envPath} />
      <Suspense fallback={<RecentActivitySkeleton />}>
        <RecentActivity environmentId={environmentId} envPath={envPath} />
      </Suspense>
    </>
  );
}
