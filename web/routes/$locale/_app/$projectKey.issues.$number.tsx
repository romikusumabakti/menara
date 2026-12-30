import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { Skeleton } from "@/components/ui/skeleton";
import { issueKey } from "@/lib/issue-key";
import { canProject } from "@/lib/permissions";
import { listIssueAttachmentsQuery } from "@/web/api/issue-attachments";
import {
  getIssueDetailQuery,
  type IssueDetail,
  listIssuesQuery,
} from "@/web/api/issues";
import { getJiraLinkQuery } from "@/web/api/jira";
import { listLabelsQuery } from "@/web/api/labels";
import {
  getMyProjectAccessQuery,
  getProjectWithEnvironmentsQuery,
} from "@/web/api/project-catalog";
import { useMe } from "@/web/api/session";
import { listIssueTestRunsQuery } from "@/web/api/test-runs";
import { listAssignableUsersQuery } from "@/web/api/users";
import {
  type PageSubject,
  usePagePlace,
  usePageSubject,
} from "@/web/components/assistant/page-subject";
import { LocaleNotFoundContent } from "@/web/components/locale-fallbacks";
import { loaderQuery } from "@/web/query-client";
import { issueDetailSearch } from "@/web/search-params";
import { IssueDetailClient } from "./-components/project/issue-detail-client";

function issueNumber(raw: string): number | null {
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export const Route = createFileRoute(
  "/$locale/_app/$projectKey/issues/$number"
)({
  // `?comment=<id>`: a comment permalink (focused once the page is drawn).
  validateSearch: issueDetailSearch,
  // The number is a positive integer, or this is not an issue URL.
  beforeLoad: ({ params: { number } }) => {
    if (!issueNumber(number)) throw notFound();
  },
  loader: async ({
    params: { projectKey, number },
    context: { queryClient },
  }) => {
    const issue = await queryClient.query(
      getIssueDetailQuery(projectKey, issueNumber(number) ?? 0)
    );
    if (!issue) throw notFound();
    await Promise.all([
      loaderQuery(
        queryClient,
        getProjectWithEnvironmentsQuery(issue.project.id)
      ),
      loaderQuery(queryClient, listAssignableUsersQuery(issue.project.id)),
      loaderQuery(queryClient, listLabelsQuery()),
      loaderQuery(queryClient, listIssuesQuery(issue.project.id)),
      loaderQuery(queryClient, listIssueAttachmentsQuery(issue.id)),
      loaderQuery(queryClient, listIssueTestRunsQuery(issue.id)),
      loaderQuery(queryClient, getJiraLinkQuery(issue.project.id)),
      loaderQuery(queryClient, getMyProjectAccessQuery()),
    ]);
  },
  pendingComponent: IssuePending,
  component: IssueDetailPage,
});

function IssueDetailPage() {
  const { projectKey, number } = Route.useParams();
  const issue = useSuspenseQuery(
    getIssueDetailQuery(projectKey, issueNumber(number) ?? 0)
  ).data;
  // Deleted while open: a refetch finds nothing. Shown in place, since a
  // `notFound()` thrown while rendering belongs to this route alone and ends
  // at the router's bare error screen, taking the shell, and a question being
  // sent beside the page, with it.
  if (!issue) return <LocaleNotFoundContent />;
  return <IssueDetailContent issue={issue} />;
}

function IssueDetailContent({ issue }: { issue: IssueDetail }) {
  const { projectKey, number } = Route.useParams();
  const { comment: focusCommentId } = Route.useSearch();
  const queryClient = useQueryClient();
  const me = useMe();
  const detailQuery = getIssueDetailQuery(projectKey, issueNumber(number) ?? 0);
  const projectId = issue.project.id;
  usePagePlace({ projectId, environmentId: null });
  const subject: PageSubject = {
    subject: { kind: "issue", issueId: issue.id },
    label: issueKey({ ...issue, projectKey: issue.project.key }),
    projectId,
    environmentId: issue.environmentId,
  };
  usePageSubject(subject);
  const project = useSuspenseQuery(
    getProjectWithEnvironmentsQuery(issue.project.id)
  ).data;
  const users = useSuspenseQuery(
    listAssignableUsersQuery(issue.project.id)
  ).data;
  const allLabels = useSuspenseQuery(listLabelsQuery()).data;
  const allIssues = useSuspenseQuery(listIssuesQuery(issue.project.id)).data;
  const attachments = useSuspenseQuery(
    listIssueAttachmentsQuery(issue.id)
  ).data;
  const testRuns = useSuspenseQuery(listIssueTestRunsQuery(issue.id)).data;
  const jiraLink = useSuspenseQuery(getJiraLinkQuery(issue.project.id)).data;
  // Viewers read issues; changing one takes `issue: write` (as the server).
  const roles = useSuspenseQuery(getMyProjectAccessQuery()).data.roles;
  const canEdit = canProject(roles[issue.project.id] ?? null, {
    issue: ["write"],
  });
  // Only rendered when this specific issue is mirrored — a linked project can
  // still hold issues that were created here and never pushed.
  const jiraUrl =
    issue.jiraKey && jiraLink
      ? `${jiraLink.connection.baseUrl}/browse/${issue.jiraKey}`
      : null;
  const environments =
    project?.environments.map((e) => ({ id: e.id, name: e.name })) ?? [];
  // Candidate parents: every other issue in the project (self and descendants
  // are filtered client-side to keep the tree acyclic).
  const siblings = allIssues
    .filter((i) => i.id !== issue.id)
    .map((i) => ({
      id: i.id,
      number: i.number,
      jiraKey: i.jiraKey,
      title: i.title,
    }));

  return (
    <IssueDetailClient
      issue={issue}
      users={users}
      environments={environments}
      siblings={siblings}
      attachments={attachments}
      testRuns={testRuns}
      allLabels={allLabels}
      canEdit={canEdit}
      jiraUrl={jiraUrl}
      subject={subject}
      viewerId={me?.user.id ?? null}
      focusCommentId={focusCommentId ?? null}
      // Always from the server, bypassing the cache's freshness.
      onReload={() => queryClient.fetchQuery({ ...detailQuery, staleTime: 0 })}
    />
  );
}

// The detail page has no ancestor `loading.tsx`, so without this one a click
// from the issue list hangs on the old page until every query resolves. Mirrors
// `issue-detail-client`: title and description in the main column, then
// comments; the properties sidebar from `@3xl/page`, 28px down where it rests
// (under the compact header's place) when nothing sits above the layout.
function IssuePending() {
  return (
    <div className="grid w-full max-w-6xl grid-cols-1 gap-8 @3xl/page:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="flex min-w-0 max-w-3xl flex-col gap-6">
        <div className="flex flex-col gap-1.5">
          <Skeleton className="h-7 w-2/3" />
          <Skeleton className="h-4 w-48" />
        </div>
        {/* The chip row below @3xl/page. */}
        <div className="flex flex-wrap gap-1.5 @3xl/page:hidden">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={`chip-${i}`} className="h-6 w-20" />
          ))}
        </div>
        <Skeleton className="h-32 w-full" />
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-28" />
          {Array.from({ length: 2 }, (_, i) => (
            <div key={`comment-${i}`} className="flex flex-col gap-2">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-12 w-full" />
            </div>
          ))}
        </div>
      </div>
      {/* Status, priority, assignee, type, labels, environment. */}
      <div className="hidden flex-col gap-2 @3xl/page:mt-7 @3xl/page:flex">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={`row-${i}`} className="h-8 w-full" />
        ))}
      </div>
    </div>
  );
}
