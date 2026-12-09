import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { PageHeader } from "@/components/page-header";
import { getEnvironmentByIdQuery } from "@/web/api/environments";
import {
  HISTORY_SEARCH_KEYS,
  type HistorySearch,
  listEnvironmentRunsInfiniteQuery,
  runsFiltersFromSearch,
} from "@/web/api/runs";
import { loaderQuery } from "@/web/query-client";
import { HistoryClient } from "./-components/env/history-client";
import { HistoryPending } from "./-components/env/skeletons";

export const Route = createFileRoute(
  "/$locale/_app/$projectKey/$envSlug/history/"
)({
  // The table's search and facets live in the URL (`hist_*`); they become the
  // server query, so the loader reads the same params. Old pager params are
  // dropped.
  validateSearch: (search: Record<string, unknown>): HistorySearch => {
    const out: HistorySearch = {};
    for (const key of HISTORY_SEARCH_KEYS) {
      const value = search[key];
      if (typeof value === "string" && value) out[key] = value;
    }
    return out;
  },
  loaderDeps: ({ search }) => ({ search }),
  loader: async ({
    deps: { search },
    context: { queryClient, environmentId },
  }) => {
    await Promise.all([
      loaderQuery(queryClient, getEnvironmentByIdQuery(environmentId)),
      queryClient.ensureInfiniteQueryData(
        listEnvironmentRunsInfiniteQuery(
          environmentId,
          runsFiltersFromSearch(search)
        )
      ),
    ]);
  },
  pendingComponent: HistoryPending,
  component: HistoryPage,
});

function HistoryPage() {
  const { environmentId } = Route.useRouteContext();
  const { projectKey, envSlug } = Route.useParams();
  const search = Route.useSearch();
  const t = useTranslations("history");
  const tCommon = useTranslations("common");
  const environment = useSuspenseQuery(
    getEnvironmentByIdQuery(environmentId)
  ).data;

  if (!environment) {
    return <p>{tCommon("environmentNotFound")}</p>;
  }

  return (
    <>
      <PageHeader title={t("title")} subtitle={t("subtitle")} />
      <HistoryClient
        environmentId={environmentId}
        envPath={`/${projectKey}/${envSlug}`}
        search={search}
      />
    </>
  );
}
