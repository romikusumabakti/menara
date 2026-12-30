import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { useTranslations } from "use-intl";
import {
  ENV_ROW_RUNNING_GRID,
  EnvironmentRowList,
} from "@/components/environment-row";
import { PageHeader } from "@/components/page-header";
import { PageHeaderSkeleton } from "@/components/skeletons/page-header-skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Link, redirect } from "@/i18n/navigation";
import { canProject, SETUP_PERMISSIONS } from "@/lib/permissions";
import { getProjectRunningQuery } from "@/web/api/environments";
import {
  getMyProjectAccessQuery,
  getProjectByKeyWithEnvironmentsQuery,
} from "@/web/api/project-catalog";
import { listGroupsQuery } from "@/web/api/project-groups";
import { getEnvironmentsLastActivityQuery } from "@/web/api/runs";
import { usePagePlace } from "@/web/components/assistant/page-subject";
import { requireProjectRole } from "@/web/project-guard";

// Old `?tab=` links (issues and members lived here as tabs). Milestones no
// longer exist, so `?tab=milestones` is an unknown tab and stays on the Environments page.
const REDIRECT_TABS = ["issues", "members"] as const;
type RedirectTab = (typeof REDIRECT_TABS)[number];
const isRedirectTab = (value: unknown): value is RedirectTab =>
  REDIRECT_TABS.includes(value as RedirectTab);

export const Route = createFileRoute("/$locale/_app/$projectKey/")({
  // `tab` and `status` are only read to redirect old links; `tab=environments`
  // or an unknown tab just stays here.
  validateSearch: (
    search: Record<string, unknown>
  ): { status?: string; tab?: RedirectTab } => ({
    status: typeof search.status === "string" ? search.status : undefined,
    tab: isRedirectTab(search.tab) ? search.tab : undefined,
  }),
  // 404 when the project is unknown or invisible to the caller.
  beforeLoad: async ({
    params: { locale, projectKey },
    search: { status, tab },
    context: { queryClient },
  }) => {
    if (tab === "members") {
      redirect(`/${projectKey}/settings?tab=members`, locale);
    }
    if (tab) {
      const qs =
        tab === "issues" && status
          ? `?status=${encodeURIComponent(status)}`
          : "";
      redirect(`/${projectKey}/${tab}${qs}`, locale);
    }
    const project = await queryClient.query(
      getProjectByKeyWithEnvironmentsQuery(projectKey)
    );
    if (!project) throw notFound();
    await requireProjectRole(queryClient, project.id);
  },
  loader: async ({ params: { projectKey }, context: { queryClient } }) => {
    const [project] = await Promise.all([
      queryClient.query(getProjectByKeyWithEnvironmentsQuery(projectKey)),
      queryClient.query(getEnvironmentsLastActivityQuery()),
      queryClient.query(listGroupsQuery()),
    ]);
    if (!project) throw notFound();
    await requireProjectRole(queryClient, project.id);
    // The rows fill the running versions in; the page does not wait for them.
    void queryClient.prefetchQuery(getProjectRunningQuery(project.id));
  },
  pendingComponent: ProjectPending,
  component: ProjectOverviewPage,
});

function ProjectOverviewPage() {
  const { projectKey } = Route.useParams();
  const tOv = useTranslations("projectOverview");
  const project = useSuspenseQuery(
    getProjectByKeyWithEnvironmentsQuery(projectKey)
  ).data;
  const lastActivity = useSuspenseQuery(
    getEnvironmentsLastActivityQuery()
  ).data;
  const roles = useSuspenseQuery(getMyProjectAccessQuery()).data.roles;
  const groups = useSuspenseQuery(listGroupsQuery()).data;
  const running = useQuery({
    ...getProjectRunningQuery(project?.id ?? ""),
    enabled: Boolean(project),
  });
  if (!project) throw notFound();
  usePagePlace({ projectId: project.id, environmentId: null });
  const group = groups.find((g) => g.id === project.groupId);
  const role = roles[project.id] ?? null;
  // Engineers set environments up on the project's servers (the page
  // offers only the ones they may place on).
  const canCreateEnvironment = canProject(role, SETUP_PERMISSIONS);

  return (
    <>
      <PageHeader
        title={project.name}
        badge={
          <Badge variant="secondary" className="font-mono">
            {project.key}
          </Badge>
        }
        subtitle={group?.name}
        action={
          canCreateEnvironment ? (
            <Button
              nativeButton={false}
              render={<Link href={`/${project.key}/environments/new`} />}
            >
              <Plus className="size-4" />
              {tOv("newEnvironment")}
            </Button>
          ) : undefined
        }
      />

      <div className="flex flex-col gap-4">
        {project.environments.length === 0 ? (
          <Empty className="shrink-0 flex-none border border-dashed">
            <EmptyHeader>
              <EmptyTitle>{tOv("noEnvironments")}</EmptyTitle>
              <EmptyDescription>
                {tOv("noEnvironmentsDescription")}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Card className="py-0 overflow-hidden">
            <CardContent className="p-0">
              <EnvironmentRowList
                environments={project.environments}
                projectKey={project.key}
                lastActivity={lastActivity}
                running={running}
              />
            </CardContent>
          </Card>
        )}
      </div>
    </>
  );
}

// No ancestor boundary covers this route. Shapes the page: header (the key
// badge sits beside the title), environment rows.
function ProjectPending() {
  return (
    <>
      <PageHeaderSkeleton />
      <div className="flex flex-col gap-4">
        <Card className="py-0 overflow-hidden">
          <CardContent className="p-0">
            <ul className="flex flex-col divide-y">
              {Array.from({ length: 6 }, (_, i) => (
                <li
                  key={`env-${i}`}
                  className={`flex items-center gap-3 px-4 py-2.5 ${ENV_ROW_RUNNING_GRID}`}
                >
                  <Skeleton className="size-3.5 shrink-0 rounded-full" />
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
          </CardContent>
        </Card>
      </div>
    </>
  );
}
