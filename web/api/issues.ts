import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import type { z } from "zod";
import type { IssueSort, IssueView } from "@/lib/issue-query";
import type { issueStatusSchema } from "@/lib/validation";
import { api, orFailure, type PostJson } from "@/web/api/client";

type Status = z.infer<typeof issueStatusSchema>;

const routes = api.api.issues;
type Body<K extends keyof typeof routes> = PostJson<typeof routes, K>;

/** The global issues list's filters, sort and page (server: IssueQuery). */
export type IssueQuery = {
  /** Free text over the title and the human key (`CMEM-42`). */
  q?: string;
  status?: string;
  view?: IssueView;
  projectId?: string;
  labelId?: string;
  priority?: string;
  /** Restrict to one assignee — the "assigned to me" toggle. */
  assigneeId?: string;
  sort?: IssueSort;
  desc?: boolean;
  offset?: number;
  limit?: number;
  /** The previous page's `nextCursor`; wins over `offset`. */
  cursor?: string;
};

export async function getOpenIssueCounts() {
  return parseResponse(routes["get-open-issue-counts"].$get());
}

export const getOpenIssueCountsQuery = (
  ...args: Parameters<typeof getOpenIssueCounts>
) =>
  queryOptions({
    queryKey: ["issues", "getOpenIssueCounts", args],
    queryFn: () => getOpenIssueCounts(...args),
  });

export async function getAssignedIssueCounts() {
  return parseResponse(routes["get-assigned-issue-counts"].$get());
}

export const getAssignedIssueCountsQuery = (
  ...args: Parameters<typeof getAssignedIssueCounts>
) =>
  queryOptions({
    queryKey: ["issues", "getAssignedIssueCounts", args],
    queryFn: () => getAssignedIssueCounts(...args),
  });

/** The project keys (Menara and mirrored Jira) whose issue keys link in text. */
export async function listIssueKeyPrefixes() {
  return parseResponse(routes["list-issue-key-prefixes"].$get());
}

export const issueKeyPrefixesQuery = () =>
  queryOptions({
    queryKey: ["issues", "listIssueKeyPrefixes"],
    queryFn: listIssueKeyPrefixes,
    // Projects and Jira links change rarely; a refetch after a mutation
    // (invalidateAfterMutation) still refreshes it.
    staleTime: 5 * 60_000,
  });

/** Where an issue key (Menara or Jira) points, among the issues the user sees. */
export async function resolveIssueKey(key: string) {
  return parseResponse(routes["resolve-issue-key"].$get({ query: { key } }));
}

export async function getIssueDetail(projectKey: string, number: number) {
  return parseResponse(
    routes["get-issue-detail"].$get({
      query: { projectKey, number: String(number) },
    })
  );
}

export const getIssueDetailQuery = (
  ...args: Parameters<typeof getIssueDetail>
) =>
  queryOptions({
    queryKey: ["issues", "getIssueDetail", args],
    queryFn: () => getIssueDetail(...args),
  });

export async function listAllIssues(query: IssueQuery = {}) {
  return parseResponse(
    routes["list-all-issues"].$get({ query: { q: JSON.stringify(query) } })
  );
}

export const listAllIssuesQuery = (...args: Parameters<typeof listAllIssues>) =>
  queryOptions({
    queryKey: ["issues", "listAllIssues", args],
    queryFn: () => listAllIssues(...args),
  });

/** Infinite scroll over the list: each page's `nextCursor` opens the next. */
export const listAllIssuesInfiniteQuery = (
  query: Omit<IssueQuery, "cursor" | "offset">
) =>
  infiniteQueryOptions({
    queryKey: ["issues", "listAllIssuesInfinite", query],
    queryFn: ({ pageParam }) =>
      listAllIssues(pageParam ? { ...query, cursor: pageParam } : query),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });

/** `statuses` omitted lists every status. */
export async function listIssues(
  projectId: string,
  statuses?: readonly Status[]
) {
  return parseResponse(
    routes["list-issues"].$get({
      query: { projectId, statuses: statuses?.join(",") },
    })
  );
}

export const listIssuesQuery = (...args: Parameters<typeof listIssues>) =>
  queryOptions({
    queryKey: ["issues", "listIssues", args],
    queryFn: () => listIssues(...args),
  });

export async function getIssueFormOptions(projectId: string) {
  return parseResponse(
    routes["get-issue-form-options"].$get({ query: { projectId } })
  );
}

export const getIssueFormOptionsQuery = (
  ...args: Parameters<typeof getIssueFormOptions>
) =>
  queryOptions({
    queryKey: ["issues", "getIssueFormOptions", args],
    queryFn: () => getIssueFormOptions(...args),
  });

export async function addComment(
  issueId: Body<"add-comment">["issueId"],
  body: Body<"add-comment">["body"]
) {
  return orFailure(
    () =>
      parseResponse(routes["add-comment"].$post({ json: { issueId, body } })),
    (message) => ({ success: false, message }) as const
  );
}

export async function createIssue(data: Body<"create-issue">["data"]) {
  return orFailure(
    () => parseResponse(routes["create-issue"].$post({ json: { data } })),
    (message) => ({ success: false, message }) as const
  );
}

/**
 * With `data.expectedUpdatedAt` (the `updatedAt` the editor saw) a stale save
 * fails with `code: "issueChanged"` instead of overwriting; the result's
 * `data.updatedAt` is the next one to send.
 */
export async function updateIssue(
  id: Body<"update-issue">["id"],
  data: Body<"update-issue">["data"]
) {
  return orFailure(
    () => parseResponse(routes["update-issue"].$post({ json: { id, data } })),
    (message, error) => ({ success: false, message, code: error.code }) as const
  );
}

export async function setIssueStatus(
  id: Body<"set-issue-status">["id"],
  status: Body<"set-issue-status">["status"]
) {
  return orFailure(
    () =>
      parseResponse(routes["set-issue-status"].$post({ json: { id, status } })),
    (message) => ({ success: false, message }) as const
  );
}

export async function bulkSetStatus(
  ids: Body<"bulk-set-status">["ids"],
  status: Body<"bulk-set-status">["status"]
) {
  return orFailure(
    () =>
      parseResponse(routes["bulk-set-status"].$post({ json: { ids, status } })),
    (message) => ({ success: false, message }) as const
  );
}

export async function bulkSetAssignee(
  ids: Body<"bulk-set-assignee">["ids"],
  assigneeId: Body<"bulk-set-assignee">["assigneeId"]
) {
  return orFailure(
    () =>
      parseResponse(
        routes["bulk-set-assignee"].$post({ json: { ids, assigneeId } })
      ),
    (message) => ({ success: false, message }) as const
  );
}

export async function bulkDeleteIssues(ids: Body<"bulk-delete-issues">["ids"]) {
  return orFailure(
    () => parseResponse(routes["bulk-delete-issues"].$post({ json: { ids } })),
    (message) => ({ success: false, message }) as const
  );
}

export async function deleteIssue(id: Body<"delete-issue">["id"]) {
  return orFailure(
    () => parseResponse(routes["delete-issue"].$post({ json: { id } })),
    (message) => ({ success: false, message }) as const
  );
}

export type AssignedIssueCounts = Awaited<
  ReturnType<typeof getAssignedIssueCounts>
>;
export type GlobalIssue = Awaited<
  ReturnType<typeof listAllIssues>
>["rows"][number];
export type IssueWithMeta = Awaited<ReturnType<typeof listIssues>>[number];
export type IssueDetail = NonNullable<
  Awaited<ReturnType<typeof getIssueDetail>>
>;
export type IssueFormOptions = Awaited<ReturnType<typeof getIssueFormOptions>>;
