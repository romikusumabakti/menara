import { createFileRoute, notFound } from "@tanstack/react-router";
import { getRunQuery } from "@/web/api/runs";
import { orNotFound } from "@/web/project-guard";
import { loaderQuery } from "@/web/query-client";
import { RunPage } from "./-components/env/run-page";
import { RunPending } from "./-components/env/skeletons";

// One run's page, linkable and reload-safe. An unknown run, one in a project
// the caller can't see (the API's 404), or one of another environment is the
// app's not-found page.
export const Route = createFileRoute(
  "/$locale/_app/$projectKey/$envSlug/history/$runId"
)({
  loader: async ({
    params: { runId },
    context: { queryClient, environmentId },
  }) => {
    const run = await orNotFound(loaderQuery(queryClient, getRunQuery(runId)));
    if (run.environmentId !== environmentId) throw notFound();
  },
  pendingComponent: RunPending,
  component: RunRoute,
});

function RunRoute() {
  const { projectKey, envSlug, runId } = Route.useParams();
  return <RunPage runId={runId} envPath={`/${projectKey}/${envSlug}`} />;
}
