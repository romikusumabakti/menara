import {
  type QueryClient,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import {
  GlobalIssuesBoard,
  GlobalIssuesTable,
} from "@/components/global-issues-client";
import { PageHeader } from "@/components/page-header";
import { prefetchIssueBoard } from "@/components/paged-issue-board";
import { DataTableSkeleton } from "@/components/skeletons/data-table-skeleton";
import { PageHeaderSkeleton } from "@/components/skeletons/page-header-skeleton";
import { defaultIssueTarget } from "@/lib/home/layout";
import { parseIssueParams } from "@/lib/issue-query";
import {
  listIssueProjectsQuery,
  listRecentEnvironmentsQuery,
} from "@/web/api/home";
import {
  issueQueryFromSearch,
  listAllIssuesInfiniteQuery,
  toBoardQuery,
} from "@/web/api/issues";
import { listLabelsQuery } from "@/web/api/labels";
import { listProjectsQuery } from "@/web/api/project-catalog";
import { listSavedViewsQuery } from "@/web/api/saved-views";
import { meQuery } from "@/web/api/session";
import { listAssignableUsersAcrossProjectsQuery } from "@/web/api/users";
import { requireProjectUser } from "@/web/project-guard";
import { loaderQuery } from "@/web/query-client";
import type { SearchRecord } from "@/web/search-params";
import { HomeIssueDialogProvider } from "./-components/home/home-issue-dialog";
import { NewIssueButton } from "./-components/home/new-issue-button";

// Filters and sort live in the query string (see lib/issue-query.ts), so
// every key passes through untouched: saved views and shared links keep the
// exact shape they have always had.
type IssuesSearch = SearchRecord;

function isBoardView(search: IssuesSearch) {
  return parseIssueParams(search).filters.view === "board";
}

export const Route = createFileRoute("/$locale/_app/issues")({
  validateSearch: (search: Record<string, unknown>): IssuesSearch => {
    const out: IssuesSearch = {};
    for (const [key, value] of Object.entries(search)) {
      if (typeof value === "string") out[key] = value;
      else if (
        Array.isArray(value) &&
        value.every((item) => typeof item === "string")
      ) {
        out[key] = value as string[];
      }
    }
    return out;
  },
  // staff sees no project, so it has no issue to list.
  beforeLoad: async ({ context: { queryClient } }) => {
    await requireProjectUser(queryClient);
  },
  loaderDeps: ({ search }) => ({ search }),
  loader: async ({ deps: { search }, context: { queryClient } }) => {
    const me = await queryClient.query(meQuery());
    if (!me) return;
    // New issue, as on Home: where the caller may file one, defaulting to the
    // last-opened writable environment. A failure only hides the button.
    const issueTargets = Promise.allSettled([
      queryClient.query(listIssueProjectsQuery()),
      queryClient.query(listRecentEnvironmentsQuery()),
    ]);
    await Promise.all([
      loadIssues(queryClient, search, me.user.id),
      loaderQuery(queryClient, listAssignableUsersAcrossProjectsQuery()),
      loaderQuery(queryClient, listLabelsQuery()),
      loaderQuery(queryClient, listSavedViewsQuery()),
      // From the project table, not from the loaded issues: a project with no
      // issue on the current page must still be selectable in the filter.
      loaderQuery(queryClient, listProjectsQuery()),
    ]);
    for (const r of await issueTargets) {
      if (r.status === "rejected")
        console.error("Issue target query failed:", r.reason);
    }
  },
  pendingComponent: IssuesPending,
  component: GlobalIssuesPage,
});

function loadIssues(
  queryClient: QueryClient,
  search: IssuesSearch,
  meId: string
) {
  const query = issueQueryFromSearch(search, meId);
  // The table opens on its first cursor page, the board on the counts and
  // the first page of each column it shows.
  return isBoardView(search)
    ? prefetchIssueBoard(queryClient, toBoardQuery(query))
    : queryClient.ensureInfiniteQueryData(listAllIssuesInfiniteQuery(query));
}

function IssuesPending() {
  return (
    <>
      <PageHeaderSkeleton />
      <DataTableSkeleton fillHeight columns={7} />
    </>
  );
}

function GlobalIssuesPage() {
  const t = useTranslations("issues");
  const search = Route.useSearch();
  const me = useSuspenseQuery(meQuery()).data;
  const { filters } = parseIssueParams(search);
  const query = issueQueryFromSearch(search, me?.user.id ?? "");
  const users = useSuspenseQuery(listAssignableUsersAcrossProjectsQuery()).data;
  const allLabels = useSuspenseQuery(listLabelsQuery()).data;
  const savedViews = useSuspenseQuery(listSavedViewsQuery()).data;
  const projects = useSuspenseQuery(listProjectsQuery()).data;
  const issueProjects =
    useQuery({ ...listIssueProjectsQuery(), retryOnMount: false }).data ?? [];
  const recent =
    useQuery({ ...listRecentEnvironmentsQuery(), retryOnMount: false }).data ??
    [];
  const target = defaultIssueTarget(
    recent,
    new Set(issueProjects.map((p) => p.id))
  );

  const listProps = {
    users,
    allLabels,
    projects: projects.map((p) => ({ id: p.id, name: p.name })),
    savedViews,
    filters,
  };

  return (
    <HomeIssueDialogProvider projects={issueProjects} defaultTarget={target}>
      <PageHeader
        title={t("globalTitle")}
        subtitle={t("globalSubtitle")}
        action={<NewIssueButton />}
      />
      {isBoardView(search) ? (
        <GlobalIssuesBoard query={query} {...listProps} />
      ) : (
        <GlobalIssuesTable query={query} {...listProps} />
      )}
    </HomeIssueDialogProvider>
  );
}
