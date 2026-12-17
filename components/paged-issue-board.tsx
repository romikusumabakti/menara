import {
  type QueryClient,
  useInfiniteQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import {
  type BoardColumn,
  type BoardColumns,
  type BoardIssue,
  IssueBoard,
  STATUSES,
  type Status,
  type Swimlane,
} from "@/components/issues-board";
import {
  type BoardQuery,
  boardColumnQuery,
  countIssuesByStatusQuery,
  type GlobalIssue,
  moveBoardCard,
  setIssueStatus,
} from "@/web/api/issues";
import { loaderQuery } from "@/web/query-client";

/** localStorage key of the columns a user folded into strips (per browser). */
export const BOARD_COLLAPSED_KEY = "menara:board-collapsed";

/** Done work stays out of the way until asked for. */
const DEFAULT_COLLAPSED: readonly Status[] = ["resolved", "closed"];

function readCollapsed(): ReadonlySet<Status> {
  try {
    const raw = localStorage.getItem(BOARD_COLLAPSED_KEY);
    if (raw === null) return new Set(DEFAULT_COLLAPSED);
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set(DEFAULT_COLLAPSED);
    return new Set(STATUSES.filter((s) => parsed.includes(s)));
  } catch {
    // No storage (private mode) or a junk value: the default.
    return new Set(DEFAULT_COLLAPSED);
  }
}

function writeCollapsed(collapsed: ReadonlySet<Status>) {
  try {
    localStorage.setItem(
      BOARD_COLLAPSED_KEY,
      JSON.stringify(STATUSES.filter((s) => collapsed.has(s)))
    );
  } catch {
    // Private mode: the choice just doesn't persist.
  }
}

/**
 * Load what a board opens on: the counts and the first page of every column
 * the user has not collapsed. A route loader calls it, so the board renders
 * with its cards instead of a loading line per column.
 */
export async function prefetchIssueBoard(
  client: QueryClient,
  query: BoardQuery
) {
  const collapsed = readCollapsed();
  await Promise.all([
    loaderQuery(client, countIssuesByStatusQuery(query)),
    ...STATUSES.filter((s) => !collapsed.has(s)).map((s) =>
      client.ensureInfiniteQueryData(boardColumnQuery(query, s))
    ),
  ]);
}

function toCard(i: GlobalIssue): BoardIssue {
  return {
    id: i.id,
    number: i.number,
    title: i.title,
    status: i.status,
    type: i.type,
    priority: i.priority,
    keyPrefix: i.project.key,
    jiraKey: i.jiraKey,
    jiraStatusName: i.jiraStatusName,
    jiraStatusIsDefault: i.jiraStatusIsDefault,
    projectName: i.project.name,
    envName: i.environment ? i.environment.name : null,
    assignee: i.assignee,
    labels: i.labels,
  };
}

/** One column's cursor-paged list; nothing is fetched while it is collapsed. */
function useColumn(
  query: BoardQuery,
  status: Status,
  collapsed: ReadonlySet<Status>,
  total: number
): { column: BoardColumn; rows: GlobalIssue[] } {
  const list = useInfiniteQuery({
    ...boardColumnQuery(query, status),
    enabled: !collapsed.has(status),
  });
  const pages = list.data?.pages;
  const rows = React.useMemo(() => {
    // A card moved in while its old copy sat on a later page, or a row that
    // shifted pages between two loads, shows once.
    const seen = new Set<string>();
    return (pages ?? [])
      .flatMap((page) => page.rows)
      .filter((row) => !seen.has(row.id) && seen.add(row.id));
  }, [pages]);
  const issues = React.useMemo(() => rows.map(toCard), [rows]);
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage, refetch } =
    list;
  return {
    rows,
    column: {
      issues,
      total,
      hasNextPage,
      isFetchingNextPage,
      isLoading: list.isPending && !collapsed.has(status),
      isError,
      // A failed first page retries the query; a failed later page, itself.
      fetchNextPage: () => void (pages ? fetchNextPage() : refetch()),
    },
  };
}

/**
 * The issue board over the server's list: every status column loads its own
 * pages (`BOARD_PAGE_SIZE` at a time, more as it scrolls), the headers show
 * the server's counts for the filters, and Resolved and Closed start
 * collapsed (each user's choice is kept in localStorage). A move updates the
 * two columns and their counts at once, then refetches them.
 */
export function PagedIssueBoard({
  query,
  showProject = false,
  swimlane = "none",
  empty,
}: {
  /** The board's filters (no status: the columns are the statuses). */
  query: BoardQuery;
  showProject?: boolean;
  swimlane?: Swimlane;
  /** Shown instead of the board when no issue matches the filters. */
  empty: React.ReactNode;
}) {
  const t = useTranslations("issues");
  const queryClient = useQueryClient();
  const counts = useSuspenseQuery(countIssuesByStatusQuery(query)).data;
  const [collapsed, setCollapsed] =
    React.useState<ReadonlySet<Status>>(readCollapsed);
  const toggleCollapsed = React.useCallback((status: Status) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(status)) next.add(status);
      writeCollapsed(next);
      return next;
    });
  }, []);

  const open = useColumn(query, "open", collapsed, counts.open);
  const inProgress = useColumn(
    query,
    "in_progress",
    collapsed,
    counts.in_progress
  );
  const resolved = useColumn(query, "resolved", collapsed, counts.resolved);
  const closed = useColumn(query, "closed", collapsed, counts.closed);
  const columns: BoardColumns = {
    open: open.column,
    in_progress: inProgress.column,
    resolved: resolved.column,
    closed: closed.column,
  };
  const loaded: Record<Status, GlobalIssue[]> = {
    open: open.rows,
    in_progress: inProgress.rows,
    resolved: resolved.rows,
    closed: closed.rows,
  };
  // Which column a card sits in, read when a move starts.
  const loadedRef = React.useRef(loaded);
  React.useEffect(() => {
    loadedRef.current = loaded;
  });

  const onStatusChange = React.useCallback(
    async (id: string, to: Status) => {
      const from = STATUSES.find((s) =>
        loadedRef.current[s].some((row) => row.id === id)
      );
      if (!from || from === to) return;
      const moved = await moveBoardCard(
        queryClient,
        query,
        { id, from, to },
        (o) => setIssueStatus(id, to, o)
      );
      if (moved) toast.success(t("statusUpdated"));
      else toast.error(t("updateFailed"));
    },
    [queryClient, query, t]
  );

  if (STATUSES.every((s) => counts[s] === 0)) return empty;
  return (
    <IssueBoard
      // New filters start every column at its top.
      key={JSON.stringify(query)}
      columns={columns}
      onStatusChange={onStatusChange}
      showProject={showProject}
      swimlane={swimlane}
      collapsed={collapsed}
      onToggleCollapsed={toggleCollapsed}
    />
  );
}
