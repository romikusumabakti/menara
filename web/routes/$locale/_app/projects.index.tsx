import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Info } from "lucide-react";
import { useTranslations } from "use-intl";
import { ENV_ROW_GRID } from "@/components/environment-row";
import { NewProjectButton } from "@/components/new-project-button";
import { PageHeader } from "@/components/page-header";
import { ProjectGroupsButton } from "@/components/project-groups-dialog";
import { ProjectsEmpty } from "@/components/projects-empty";
import type { SortKey } from "@/components/projects-overview";
import { ProjectsOverview } from "@/components/projects-overview";
import { PageHeaderSkeleton } from "@/components/skeletons/page-header-skeleton";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { canCreateProject, canManageProjectGroups } from "@/lib/permissions";
import { DEFAULT_PROJECT_SORT } from "@/lib/projects-sort";
import { getEnvironmentsLastOpenedQuery } from "@/web/api/environments";
import { getOpenIssueCountsQuery } from "@/web/api/issues";
import {
  getMyProjectAccessQuery,
  listProjectsWithEnvironmentsQuery,
} from "@/web/api/project-catalog";
import { listGroupsQuery } from "@/web/api/project-groups";
import { getEnvironmentsLastActivityQuery } from "@/web/api/runs";
import { meQuery, useMe } from "@/web/api/session";
import { requireProjectUser } from "@/web/project-guard";
import { loaderQuery } from "@/web/query-client";

const SORT_KEYS: SortKey[] = ["recent", "opened", "name_asc", "name_desc"];

export const Route = createFileRoute("/$locale/_app/projects/")({
  validateSearch: (
    search: Record<string, unknown>
  ): { sort?: SortKey; newEnvironment?: boolean } => ({
    sort: SORT_KEYS.find((key) => key === search.sort),
    // From the retired New app pages: where a new environment starts.
    newEnvironment:
      search.newEnvironment === true ||
      search.newEnvironment === 1 ||
      search.newEnvironment === "1"
        ? true
        : undefined,
  }),
  // staff sees no project, so the list would always be empty.
  beforeLoad: async ({ context: { queryClient } }) => {
    await requireProjectUser(queryClient);
  },
  loader: async ({ context: { queryClient } }) => {
    await Promise.all([
      loaderQuery(queryClient, listProjectsWithEnvironmentsQuery()),
      loaderQuery(queryClient, meQuery()),
      loaderQuery(queryClient, getMyProjectAccessQuery()),
      loaderQuery(queryClient, getEnvironmentsLastActivityQuery()),
      loaderQuery(queryClient, getEnvironmentsLastOpenedQuery()),
      loaderQuery(queryClient, getOpenIssueCountsQuery()),
      loaderQuery(queryClient, listGroupsQuery()),
    ]);
  },
  pendingComponent: ProjectsPending,
  component: ProjectsPage,
});

function ProjectsPage() {
  const t = useTranslations("home");
  const tNew = useTranslations("newEnvironment");
  const { sort, newEnvironment } = Route.useSearch();
  const me = useMe();
  const projects = useSuspenseQuery(listProjectsWithEnvironmentsQuery()).data;
  const access = useSuspenseQuery(getMyProjectAccessQuery()).data;
  const lastActivity = useSuspenseQuery(
    getEnvironmentsLastActivityQuery()
  ).data;
  const lastOpened = useSuspenseQuery(getEnvironmentsLastOpenedQuery()).data;
  const openIssueCounts = useSuspenseQuery(getOpenIssueCountsQuery()).data;
  const groups = useSuspenseQuery(listGroupsQuery()).data;

  const orgRole = me?.orgRole ?? "staff";
  // The list is every member's; only the create affordances depend on the role.
  const mayCreateProject = canCreateProject(orgRole);
  const mayManageGroups = canManageProjectGroups(orgRole);

  if (projects.length === 0) {
    return (
      <ProjectsEmpty
        canCreate={mayCreateProject}
        canManageGroups={mayManageGroups}
      />
    );
  }

  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle")}
        // Only "New project" here: an environment always belongs to a project,
        // so it is created from that project's card (which prefills the parent).
        action={
          mayCreateProject ? (
            <div className="flex items-center gap-2">
              {mayManageGroups && <ProjectGroupsButton />}
              <NewProjectButton />
            </div>
          ) : undefined
        }
      />
      {newEnvironment && (
        <Alert className="w-full max-w-3xl">
          <Info />
          <AlertDescription>{tNew("pickProject")}</AlertDescription>
        </Alert>
      )}
      <ProjectsOverview
        projects={projects}
        openIssueCounts={openIssueCounts}
        lastActivity={lastActivity}
        lastOpened={lastOpened}
        initialSort={sort ?? DEFAULT_PROJECT_SORT}
        projectRoles={access.roles}
        groups={groups}
        userId={me?.user.id ?? ""}
      />
    </>
  );
}

// Mirrors ProjectsOverview: search + sort row above a one-column card list,
// each card a project header over a divided list of its environments.
const CARDS = 4;
const ENVS_PER_CARD = 3;

function ProjectsPending() {
  return (
    <>
      <PageHeaderSkeleton />
      <div className="flex flex-col gap-4">
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <Skeleton className="h-9 w-full max-w-sm" />
          <Skeleton className="h-9 w-full sm:ms-auto sm:w-56" />
        </div>
        <div className="grid grid-cols-1 gap-4">
          {Array.from({ length: CARDS }, (_, c) => (
            <div
              key={`project-${c}`}
              className="rounded-xl bg-card shadow-xs ring-1 ring-foreground/10 overflow-hidden"
            >
              <div className="flex items-start gap-2 px-4 py-3 border-b">
                <div className="flex flex-col gap-1 min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    {/* Project name renders at the base size (24px line box),
                        not `text-sm`, so this bar is taller than the row bars. */}
                    <Skeleton className="h-6 w-44" />
                    <Skeleton className="h-4 w-12 shrink-0" />
                  </div>
                  <Skeleton className="h-4 w-36" />
                </div>
                <Skeleton className="h-8 w-8 shrink-0 sm:w-32" />
              </div>
              <ul className="flex flex-col divide-y">
                {Array.from({ length: ENVS_PER_CARD }, (_, e) => (
                  <li
                    key={`env-${c}-${e}`}
                    className={`flex items-center gap-3 px-4 py-2.5 ${ENV_ROW_GRID}`}
                  >
                    <Skeleton className="size-3.5 shrink-0 rounded-full" />
                    {/* Bar heights track the line boxes they stand in for —
                        `text-sm` name (20px) over `text-xs` detail (16px), with
                        the row's own `gap-0.5` — so the row does not grow when
                        the real content lands. From @5xl/page the detail line
                        becomes three cells in the row's grid, like the real
                        row. */}
                    <div className="flex flex-col gap-0.5 min-w-0 flex-1 @5xl/page:contents">
                      <Skeleton className="h-5 w-40" />
                      <Skeleton className="h-4 w-28 @5xl/page:hidden" />
                      <Skeleton className="hidden h-4 w-14 @5xl/page:block" />
                      <Skeleton className="hidden h-4 w-28 @5xl/page:block" />
                      <Skeleton className="hidden h-4 w-24 @5xl/page:block" />
                    </div>
                    <div className="contents @5xl/page:flex @5xl/page:items-center @5xl/page:justify-end @5xl/page:gap-3">
                      <Skeleton className="h-3 w-16 shrink-0 hidden sm:block" />
                      <Skeleton className="size-4 shrink-0" />
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
