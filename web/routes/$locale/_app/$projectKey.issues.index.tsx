import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { PageHeader } from "@/components/page-header";
import { canProject } from "@/lib/permissions";
import {
  listAllIssuesInfiniteQuery,
  listIssuesQuery,
  projectIssueQuery,
} from "@/web/api/issues";
import {
  getMyProjectAccessQuery,
  getProjectByKeyWithEnvironmentsQuery,
} from "@/web/api/project-catalog";
import { listAssignableUsersQuery } from "@/web/api/users";
import { requireProjectRole } from "@/web/project-guard";
import { loaderQuery } from "@/web/query-client";
import { IssuesPending } from "./-components/env/skeletons";
import {
  boardStatuses,
  IssuesClient,
  type ProjectIssuesSearch,
} from "./-components/issues-client";

/** The params this page reads; others (old pager params) are dropped. */
const SEARCH_KEYS = ["q", "status", "view", "iss_s", "iss_d"] as const;

export const Route = createFileRoute("/$locale/_app/$projectKey/issues/")({
  // The toolbar (search, status, view) and the table's sort live in the URL,
  // so the table and the board read the same values and a link keeps them.
  validateSearch: (search: Record<string, unknown>): ProjectIssuesSearch => {
    const out: ProjectIssuesSearch = {};
    for (const key of SEARCH_KEYS) {
      const value = search[key];
      if (typeof value === "string" && value) out[key] = value;
    }
    return out;
  },
  loaderDeps: ({ search }) => ({ search }),
  // 404 when the project is unknown or invisible to the caller.
  beforeLoad: async ({ params: { projectKey }, context: { queryClient } }) => {
    const project = await queryClient.query(
      getProjectByKeyWithEnvironmentsQuery(projectKey)
    );
    if (!project) throw notFound();
    await requireProjectRole(queryClient, project.id);
  },
  loader: async ({
    deps: { search },
    params: { projectKey },
    context: { queryClient },
  }) => {
    const project = await queryClient.query(
      getProjectByKeyWithEnvironmentsQuery(projectKey)
    );
    if (!project) throw notFound();
    await Promise.all([
      // The table opens on its first cursor page; the board takes every
      // issue of the chosen statuses and searches them in the browser.
      search.view === "board"
        ? loaderQuery(
            queryClient,
            listIssuesQuery(project.id, boardStatuses(search.status))
          )
        : queryClient.ensureInfiniteQueryData(
            listAllIssuesInfiniteQuery(projectIssueQuery(project.id, search))
          ),
      loaderQuery(queryClient, listAssignableUsersQuery(project.id)),
    ]);
  },
  pendingComponent: IssuesPending,
  component: ProjectIssuesPage,
});

function ProjectIssuesPage() {
  const { projectKey } = Route.useParams();
  const search = Route.useSearch();
  const t = useTranslations("issues");
  const project = useSuspenseQuery(
    getProjectByKeyWithEnvironmentsQuery(projectKey)
  ).data;
  if (!project) throw notFound();
  const users = useSuspenseQuery(listAssignableUsersQuery(project.id)).data;
  // Viewers read issues; creating one takes `issue: write` (as the server).
  const roles = useSuspenseQuery(getMyProjectAccessQuery()).data.roles;
  const canCreate = canProject(roles[project.id] ?? null, {
    issue: ["write"],
  });

  return (
    <>
      <PageHeader title={t("title")} subtitle={t("subtitle")} />
      {/* Issues are project-level, so no environment is preselected. */}
      <IssuesClient
        projectId={project.id}
        projectKey={project.key}
        currentEnvironmentId=""
        canCreate={canCreate}
        users={users}
        search={search}
      />
    </>
  );
}
