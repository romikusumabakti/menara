import {
  type InfiniteData,
  infiniteQueryOptions,
  type QueryClient,
  type QueryKey,
  queryOptions,
} from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import type { z } from "zod";
import {
  type IssueSort,
  type IssueView,
  parseIssueParams,
} from "@/lib/issue-query";
import type { issueStatusSchema } from "@/lib/validation";
import { api, NO_REFETCH, orFailure, type PostJson } from "@/web/api/client";
import { refetchPredicate } from "@/web/query-client";

type Status = z.infer<typeof issueStatusSchema>;

const routes = api.api.issues;
type Body<K extends keyof typeof routes> = PostJson<typeof routes, K>;

/** The issue list's filters, sort and page (server: IssueQuery). */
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

/** projectId → the Jira status map the issue list's status cell picks from. */
export async function listJiraStatusMaps() {
  return parseResponse(routes["list-jira-status-maps"].$get());
}

export const getJiraStatusMapsQuery = () =>
  queryOptions({
    queryKey: ["issues", "listJiraStatusMaps"],
    queryFn: listJiraStatusMaps,
    // Link settings change rarely; a mutation's refetch still refreshes it.
    staleTime: 5 * 60_000,
  });

export type JiraStatusMaps = Awaited<ReturnType<typeof listJiraStatusMaps>>;

/**
 * The row changes a Jira status pick makes, for the list's optimistic patch:
 * the Jira status, and the Menara status it maps to.
 */
export function jiraStatusChanges(
  map: JiraStatusMaps[string] | undefined,
  jiraStatusId: string
): Partial<GlobalIssue> {
  const entry = map?.find((e) => e.id === jiraStatusId);
  if (!entry) return { jiraStatusId };
  return {
    jiraStatusId,
    jiraStatusName: entry.name,
    status: entry.status,
    jiraStatusIsDefault: entry.isDefault,
  };
}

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

/** How often the issue page polls while a comment's Jira push is pending. */
export const PENDING_PUSH_POLL_MS = 3_000;

/**
 * The detail query's refetch interval: every PENDING_PUSH_POLL_MS while a
 * comment waits on its Jira push (the job runs after the post's refetch, so
 * "Sending to Jira…" would never change otherwise), off once none does.
 */
export function pendingPushRefetchInterval(
  issue:
    | {
        comments: readonly {
          pushState?: string | null;
          deletedAt?: unknown;
        }[];
      }
    | null
    | undefined
): number | false {
  return issue?.comments.some((c) => c.pushState === "pending" && !c.deletedAt)
    ? PENDING_PUSH_POLL_MS
    : false;
}

export const getIssueDetailQuery = (
  ...args: Parameters<typeof getIssueDetail>
) =>
  queryOptions({
    queryKey: ["issues", "getIssueDetail", args],
    queryFn: () => getIssueDetail(...args),
    refetchInterval: (query) => pendingPushRefetchInterval(query.state.data),
  });

export async function listAllIssues(query: IssueQuery = {}) {
  return parseResponse(
    routes["list-all-issues"].$get({ query: { q: JSON.stringify(query) } })
  );
}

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

/** One page of the global list; `total` is only on the first page. */
export type IssuePage = Awaited<ReturnType<typeof listAllIssues>>;

/**
 * The list query a `/issues` URL asks for, paged by cursor (no limit: the
 * server's page size). The board takes it through `toBoardQuery`. Page
 * params of old URLs (`iss_p`, `iss_ps`) are not read.
 */
export function issueQueryFromSearch(
  search: Record<string, string | string[] | undefined>,
  meId: string
): IssueQuery {
  const { filters, sort, desc } = parseIssueParams(search);
  const isBoard = filters.view === "board";
  return {
    q: filters.q,
    status: filters.status,
    view: isBoard ? "board" : "table",
    projectId: filters.project,
    labelId: filters.label,
    priority: filters.priority,
    assigneeId: filters.mine === "1" ? meId : filters.assignee,
    sort,
    desc,
  };
}

/**
 * The server query of a project's issue table, from its URL: the search
 * (`q`), the `status` filter and the table's sort (`iss_s`/`iss_d`, written by
 * the table). Old page params are not read.
 */
export function projectIssueQuery(
  projectId: string,
  search: Record<string, string | string[] | undefined>
): Omit<IssueQuery, "cursor" | "offset"> {
  const { filters, sort, desc } = parseIssueParams(search);
  return {
    ...(filters.q ? { q: filters.q } : {}),
    ...(filters.status ? { status: filters.status } : {}),
    view: "table",
    projectId,
    sort,
    desc,
  };
}

/**
 * The board's filters: the list query without the status (the columns are
 * the statuses), the view or the paging.
 */
export type BoardQuery = Omit<
  IssueQuery,
  "status" | "view" | "cursor" | "offset" | "limit"
>;

export function toBoardQuery({
  status: _status,
  view: _view,
  cursor: _cursor,
  offset: _offset,
  limit: _limit,
  ...query
}: IssueQuery): BoardQuery {
  return query;
}

/** Cards a board column loads at a time. */
export const BOARD_PAGE_SIZE = 50;

/** One board column: the cursor-paged list of one status. */
export const boardColumnQuery = (query: BoardQuery, status: Status) =>
  listAllIssuesInfiniteQuery({
    ...query,
    status,
    view: "board",
    limit: BOARD_PAGE_SIZE,
  });

/** Issues per status for the board's filters: its column headers. */
export async function countIssuesByStatus(query: BoardQuery) {
  return parseResponse(
    routes["count-issues-by-status"].$get({
      query: { q: JSON.stringify(query) },
    })
  );
}

export type IssueStatusCounts = Awaited<ReturnType<typeof countIssuesByStatus>>;

export const countIssuesByStatusQuery = ({
  sort: _sort,
  desc: _desc,
  ...query
}: BoardQuery) =>
  // The order does not change a count, so a sort change keeps the cache.
  queryOptions({
    queryKey: ["issues", "countIssuesByStatus", query],
    queryFn: () => countIssuesByStatus(query),
  });

type IssuePages = InfiniteData<IssuePage, string | null>;

/**
 * Move a board card from one status column to another: the card leaves the
 * source column's loaded pages and joins the top of the target's first page
 * (once, whatever the target has loaded), both counts change by one, then the
 * server is asked. Either way the two columns and the counts refetch after;
 * on success so does everything else (as after any mutation). Resolves to
 * whether the server took the move.
 */
export async function moveBoardCard(
  client: QueryClient,
  query: BoardQuery,
  move: { id: string; from: Status; to: Status },
  run: (options: typeof NO_REFETCH) => Promise<{ success: boolean }>
): Promise<boolean> {
  const fromKey = boardColumnQuery(query, move.from).queryKey;
  const toKey = boardColumnQuery(query, move.to).queryKey;
  const countsKey = countIssuesByStatusQuery(query).queryKey;
  // An in-flight refetch would overwrite the patch with older rows.
  await Promise.all(
    [fromKey, toKey, countsKey].map((queryKey) =>
      client.cancelQueries({ queryKey })
    )
  );
  let card: GlobalIssue | undefined;
  patchInfiniteRows(client, fromKey, (row) => {
    if (row.id !== move.id) return row;
    card = { ...row, status: move.to };
    return null;
  });
  const moved = card;
  if (moved) {
    client.setQueryData<IssuePages>(toKey, (old) => {
      const [first, ...rest] = old?.pages ?? [];
      if (!old || !first) return old;
      const without = (page: IssuePage) => ({
        ...page,
        rows: page.rows.filter((row) => row.id !== move.id),
      });
      return {
        ...old,
        pages: [
          { ...first, rows: [moved, ...without(first).rows] },
          ...rest.map(without),
        ],
      };
    });
  }
  client.setQueryData<IssueStatusCounts>(countsKey, (old) =>
    old
      ? {
          ...old,
          [move.from]: Math.max(0, old[move.from] - 1),
          [move.to]: old[move.to] + 1,
        }
      : old
  );

  let succeeded = false;
  try {
    succeeded = (await run(NO_REFETCH)).success;
  } catch (error) {
    console.error("Issue update failed:", error);
  }
  await Promise.all([
    client.invalidateQueries({ queryKey: fromKey }),
    client.invalidateQueries({ queryKey: toKey }),
    succeeded
      ? refetchBesidesIssueList(client)
      : client.invalidateQueries({ queryKey: countsKey }),
  ]);
  return succeeded;
}

/** The board query of a project's issue page: its search and sort. */
export function projectBoardQuery(
  projectId: string,
  search: Record<string, string | string[] | undefined>
): BoardQuery {
  return toBoardQuery(projectIssueQuery(projectId, search));
}

/**
 * Edit the rows of every loaded page of an infinite list in place. A row the
 * edit no longer lets match the filter stays where it is (Linear-style) until
 * the list refetches; return `null` to drop a row (deletes), which also takes
 * one off the first page's `total`.
 */
export function patchInfiniteRows(
  client: QueryClient,
  queryKey: QueryKey,
  patch: (row: GlobalIssue) => GlobalIssue | null
) {
  client.setQueryData<InfiniteData<IssuePage, string | null>>(
    queryKey,
    (old) => {
      if (!old) return old;
      let removed = 0;
      const pages = old.pages.map((page) => {
        const rows: GlobalIssue[] = [];
        for (const row of page.rows) {
          const next = patch(row);
          if (next) rows.push(next);
          else removed += 1;
        }
        return { ...page, rows };
      });
      const [first, ...rest] = pages;
      if (first && first.total !== null && removed > 0) {
        first.total = Math.max(0, first.total - removed);
      }
      return { ...old, pages: first ? [first, ...rest] : pages };
    }
  );
}

/**
 * A list edit applied to an infinite issue list's cached rows: `patch`
 * changes rows in place, `remove` (a delete) drops them at once.
 */
export type IssueListEdit =
  | { type: "patch"; ids: string[]; changes: Partial<GlobalIssue> }
  | { type: "remove"; ids: string[] };

/**
 * Run a list edit against an infinite issue list: patch the cached rows,
 * call the server without the usual refetch, then either keep the patch
 * (Linear-style, the row stays put until the next refetch) and refresh
 * everything else, or reload the list to drop it. `notify` reports the
 * outcome before the follow-up refetch.
 */
export async function editInfiniteIssues(
  client: QueryClient,
  queryKey: QueryKey,
  edit: IssueListEdit,
  run: (options: typeof NO_REFETCH) => Promise<{ success: boolean }>,
  notify: { failed: () => void; succeeded?: () => void }
): Promise<void> {
  // An in-flight refetch would overwrite the patch with older rows.
  await client.cancelQueries({ queryKey });
  patchInfiniteRows(client, queryKey, (row) => {
    if (!edit.ids.includes(row.id)) return row;
    return edit.type === "remove" ? null : { ...row, ...edit.changes };
  });
  let succeeded = false;
  try {
    succeeded = (await run(NO_REFETCH)).success;
  } catch (error) {
    console.error("Issue update failed:", error);
  }
  if (!succeeded) {
    notify.failed();
    // Drop the optimistic patch by reloading the real rows.
    await client.invalidateQueries({ queryKey });
    return;
  }
  notify.succeeded?.();
  await refetchBesidesIssueList(client);
}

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
  body: Body<"add-comment">["body"],
  parentCommentId?: Body<"add-comment">["parentCommentId"],
  attachmentIds?: Body<"add-comment">["attachmentIds"]
) {
  return orFailure(
    () =>
      parseResponse(
        routes["add-comment"].$post({
          json: {
            issueId,
            body,
            parentCommentId,
            ...(attachmentIds?.length ? { attachmentIds } : {}),
          },
        })
      ),
    (message) => ({ success: false, message }) as const
  );
}

/**
 * React to a comment, or take the reaction back. No refetch of every query:
 * the caller writes the answer (the comment's reactions) into the issue's
 * cache entry itself. A refusal rejects (ApiError, with its code).
 */
export async function addCommentReaction(body: Body<"add-comment-reaction">) {
  return parseResponse(
    routes["add-comment-reaction"].$post({ json: body }, NO_REFETCH)
  );
}

export async function removeCommentReaction(
  body: Body<"remove-comment-reaction">
) {
  return parseResponse(
    routes["remove-comment-reaction"].$post({ json: body }, NO_REFETCH)
  );
}

/**
 * Edit or delete one's own comment. A refusal rejects (ApiError, with its
 * code: commentNotAuthor, commentPushDisabled, commentDeleted,
 * jiraCommentRefused, jiraUnavailable, …); nothing changed then.
 */
export async function updateComment(body: Body<"update-comment">) {
  return parseResponse(routes["update-comment"].$post({ json: body }));
}

export async function deleteComment(body: Body<"delete-comment">) {
  return parseResponse(routes["delete-comment"].$post({ json: body }));
}

/**
 * Send a comment whose Jira push failed again; it shows "Sending to Jira…"
 * after the refetch. A refusal rejects (ApiError: commentPushNotFailed, …).
 */
export async function retryCommentPush(body: Body<"retry-comment-push">) {
  return parseResponse(routes["retry-comment-push"].$post({ json: body }));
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
  data: Body<"update-issue">["data"],
  options?: typeof NO_REFETCH
) {
  return orFailure(
    () =>
      parseResponse(
        routes["update-issue"].$post({ json: { id, data } }, options)
      ),
    (message, error) => ({ success: false, message, code: error.code }) as const
  );
}

export async function setIssueStatus(
  id: Body<"set-issue-status">["id"],
  status: Body<"set-issue-status">["status"],
  options?: typeof NO_REFETCH
) {
  return orFailure(
    () =>
      parseResponse(
        routes["set-issue-status"].$post({ json: { id, status } }, options)
      ),
    (message) => ({ success: false, message }) as const
  );
}

export async function bulkSetStatus(
  ids: Body<"bulk-set-status">["ids"],
  status: Body<"bulk-set-status">["status"],
  options?: typeof NO_REFETCH
) {
  return orFailure(
    () =>
      parseResponse(
        routes["bulk-set-status"].$post({ json: { ids, status } }, options)
      ),
    (message) => ({ success: false, message }) as const
  );
}

export async function bulkSetAssignee(
  ids: Body<"bulk-set-assignee">["ids"],
  assigneeId: Body<"bulk-set-assignee">["assigneeId"],
  options?: typeof NO_REFETCH
) {
  return orFailure(
    () =>
      parseResponse(
        routes["bulk-set-assignee"].$post(
          { json: { ids, assigneeId } },
          options
        )
      ),
    (message) => ({ success: false, message }) as const
  );
}

export async function bulkDeleteIssues(
  ids: Body<"bulk-delete-issues">["ids"],
  options?: typeof NO_REFETCH
) {
  return orFailure(
    () =>
      parseResponse(
        routes["bulk-delete-issues"].$post({ json: { ids } }, options)
      ),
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

/**
 * What a successful list edit refetches after patching the cached rows: every
 * active query except the infinite issue list itself, which keeps the patched
 * rows in place until its next refetch (focus, filter or sort change).
 */
export function refetchBesidesIssueList(client: QueryClient) {
  const base = refetchPredicate();
  return client.invalidateQueries({
    predicate: (query) =>
      base(query) &&
      !(
        query.queryKey[0] === "issues" &&
        query.queryKey[1] === "listAllIssuesInfinite"
      ),
  });
}
