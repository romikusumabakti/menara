import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import {
  listConfigComponentKeysQuery,
  listDeployTargetsQuery,
} from "@/web/api/deploys";
import { getEnvironmentByIdQuery } from "@/web/api/environments";
import { loaderQuery } from "@/web/query-client";
import { DeploysClient } from "./-components/env/deploys/deploys-client";
import { DeploysPending } from "./-components/env/deploys/deploys-pending";
import { deploysSearch } from "./-components/env/deploys/deploys-search";
import { PipelineSheet } from "./-components/env/deploys/pipeline-sheet";
import { deploysPollInterval } from "./-components/env/deploys/timeline-model";

export const Route = createFileRoute(
  "/$locale/_app/$projectKey/$envSlug/deploys"
)({
  validateSearch: deploysSearch,
  loader: async ({ context: { queryClient, environmentId } }) => {
    await Promise.all([
      loaderQuery(queryClient, getEnvironmentByIdQuery(environmentId)),
      loaderQuery(queryClient, listDeployTargetsQuery(environmentId)),
      loaderQuery(queryClient, listConfigComponentKeysQuery(environmentId)),
    ]);
  },
  pendingComponent: DeploysPending,
  component: DeploysPage,
});

function DeploysPage() {
  const { projectKey, envSlug } = Route.useParams();
  const { service, ci } = Route.useSearch();
  const navigate = Route.useNavigate();
  const { environmentId } = Route.useRouteContext();
  const tCommon = useTranslations("common");
  const environment = useSuspenseQuery(
    getEnvironmentByIdQuery(environmentId)
  ).data;
  const targetsQuery = useSuspenseQuery({
    ...listDeployTargetsQuery(environmentId),
    // Every 5 s while a deploy is queued or running, every 30 s while one
    // waits for the lock, so statuses move on without a manual reload.
    refetchInterval: (query) => deploysPollInterval(query.state.data),
  });
  const targets = targetsQuery.data;
  const configComponentKeys = useSuspenseQuery(
    listConfigComponentKeysQuery(environmentId)
  ).data;

  if (!environment) {
    return <p>{tCommon("environmentNotFound")}</p>;
  }

  return (
    <>
      <DeploysClient
        environment={environment}
        targets={targets}
        configComponentKeys={configComponentKeys}
        service={service}
        onServiceChange={(next) =>
          navigate({ search: { service: next }, replace: true })
        }
        onOpenPipeline={(ci) =>
          navigate({ search: (prev) => ({ ...prev, ci }) })
        }
        refreshFailed={targetsQuery.isRefetchError}
        onRetry={() => targetsQuery.refetch()}
        retrying={targetsQuery.isFetching}
        settingsHref={`/${projectKey}/${envSlug}/settings?tab=source`}
        addTargetHref={`/${projectKey}/${envSlug}/settings?tab=source&add=target`}
      />
      <PipelineSheet
        ci={ci}
        targets={targets}
        place={{ projectId: environment.projectId, environmentId }}
        // A restart's new run replaces the one shown.
        onOpenPipeline={(next) =>
          navigate({ search: (prev) => ({ ...prev, ci: next }), replace: true })
        }
        onClose={() =>
          navigate({
            search: (prev) => ({ ...prev, ci: undefined }),
            replace: true,
          })
        }
      />
    </>
  );
}
