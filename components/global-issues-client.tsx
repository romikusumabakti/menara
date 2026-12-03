import {
  type QueryKey,
  useQueryClient,
  useSuspenseInfiniteQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { CircleDot, Trash2 } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { useDialog } from "@/components/dialog-provider";
import {
  type AssignableUser,
  AssigneeSelect,
  IssueBoard,
  type Priority,
  PrioritySelect,
  STATUSES,
  type Status,
  StatusSelect,
  type Swimlane,
  TypeIcon,
} from "@/components/issues-board";
import {
  type FilterOption,
  type FilterPatch,
  IssuesFilterBar,
} from "@/components/issues-filter-bar";
import {
  IssuesSavedViews,
  type SavedViewItem,
} from "@/components/issues-saved-views";
import { LabelChips } from "@/components/label-ui";
import { PersonPicker } from "@/components/person-picker";
import { RelativeTime } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import {
  DataTable,
  type DataTableColumnDef,
  DataTableColumnHeader,
} from "@/components/ui/data-table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Link,
  usePathname,
  useRouter,
  useSearchParams,
} from "@/i18n/navigation";
import { issueKey } from "@/lib/issue-key";
import { BOARD_LIMIT, TABLE_URL_KEY } from "@/lib/issue-query";
import { stripProjectPrefix } from "@/lib/nav-path";
import type { UserRef } from "@/lib/types";
import { NO_REFETCH } from "@/web/api/client";
import {
  bulkDeleteIssues,
  bulkSetAssignee,
  bulkSetStatus,
  type GlobalIssue,
  type IssueQuery,
  listAllIssuesInfiniteQuery,
  listAllIssuesQuery,
  patchInfiniteRows,
  refetchBesidesIssueList,
  setIssueStatus,
  updateIssue,
} from "@/web/api/issues";

/**
 * One page of issues, patched in place. `remove` covers a bulk delete: the rows
 * disappear the moment the action starts instead of after the round-trip.
 */
type OptimisticAction =
  | { type: "patch"; ids: string[]; changes: Partial<GlobalIssue> }
  | { type: "remove"; ids: string[] };

/**
 * What the server sorts by when the URL says nothing — kept module-level so the
 * table sees a stable reference.
 */
const DEFAULT_SORTING = [{ id: "updatedAt", desc: true }];

/** An assignee plus where they may be assigned; `null` = every project. */
type GlobalAssignee = AssignableUser & { projectIds: string[] | null };

/**
 * The people who can take issues from all of `projectIds`. The server rejects
 * anyone else, so the pickers never offer them.
 */
export function assignableIn(
  users: GlobalAssignee[],
  projectIds: Iterable<string>
) {
  const wanted = [...new Set(projectIds)];
  return users.filter(
    (u) =>
      u.projectIds === null || wanted.every((id) => u.projectIds?.includes(id))
  );
}

/** The key a person sees: the Jira key of a mirrored issue, else our own. */
const shownKey = (issue: GlobalIssue) =>
  issueKey({
    projectKey: issue.project.key,
    number: issue.number,
    jiraKey: issue.jiraKey,
  });

/** Issue detail lives under the project key, not under the global list. */
const issueHref = (issue: GlobalIssue) =>
  `/${issue.project.key}/issues/${issue.number}`;

type ListProps = {
  users: GlobalAssignee[];
  allLabels: FilterOption[];
  projects: FilterOption[];
  savedViews: SavedViewItem[];
  filters: Record<string, string>;
};

/** The table view: every loaded cursor page, flattened, loading as you scroll. */
export function GlobalIssuesTable({
  query,
  ...props
}: ListProps & { query: Omit<IssueQuery, "cursor" | "offset"> }) {
  const options = listAllIssuesInfiniteQuery(query);
  const list = useSuspenseInfiniteQuery(options);
  const issues = React.useMemo(
    () => list.data.pages.flatMap((page) => page.rows),
    [list.data.pages]
  );
  return (
    <GlobalIssuesClient
      {...props}
      issues={issues}
      total={list.data.pages[0]?.total ?? issues.length}
      infinite={{
        queryKey: options.queryKey,
        hasNextPage: list.hasNextPage,
        isFetchingNextPage: list.isFetchingNextPage,
        isError: list.isFetchNextPageError,
        fetchNextPage: () => {
          void list.fetchNextPage();
        },
      }}
    />
  );
}

/** The board view: one capped slice of the list, no paging. */
export function GlobalIssuesBoard({
  query,
  ...props
}: ListProps & { query: IssueQuery }) {
  const page = useSuspenseQuery(listAllIssuesQuery(query)).data;
  return (
    <GlobalIssuesClient
      {...props}
      issues={page.rows}
      total={page.total ?? page.rows.length}
    />
  );
}

type InfiniteList = {
  queryKey: QueryKey;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isError: boolean;
  fetchNextPage: () => void;
};

function GlobalIssuesClient({
  issues,
  total,
  infinite,
  users,
  allLabels,
  projects,
  savedViews,
  filters,
}: ListProps & {
  /** The loaded rows, already filtered and sorted by the server. */
  issues: GlobalIssue[];
  /** Rows matching the filters on the server — the toolbar's count. */
  total: number;
  /** The table's cursor-paged list; absent for the board. */
  infinite?: InfiniteList;
}) {
  const queryClient = useQueryClient();
  const t = useTranslations("issues");
  const tCommon = useTranslations("common");
  const dialog = useDialog();
  // next/navigation (not the localized wrapper): these calls rewrite the query
  // of the path we are already on, which is locale-prefixed already. The
  // localized `Link` is still used for hrefs that need the prefix added.
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [isPending, startTransition] = React.useTransition();

  const usersById = React.useMemo(
    () =>
      Object.fromEntries(
        users.map((u): [string, UserRef] => [
          u.id,
          { id: u.id, name: u.name, image: u.image },
        ])
      ),
    [users]
  );

  // Inline edits show instantly and roll back on their own: when the action
  // fails, the transition ends without new server data and React drops the
  // optimistic layer. On success the API client's refetch (which `run()`
  // awaits, inside the same transition) supplies the real row before the layer
  // is dropped, so there is
  // no flash of stale values in either direction.
  const [rows, applyOptimistic] = React.useOptimistic(
    issues,
    (state: GlobalIssue[], action: OptimisticAction) =>
      action.type === "remove"
        ? state.filter((i) => !action.ids.includes(i.id))
        : state.map((i) =>
            action.ids.includes(i.id) ? { ...i, ...action.changes } : i
          )
  );

  /**
   * Apply a patch to the URL query — the single entry point for every filter,
   * because the query string is what the server reads to build the page.
   */
  const setParams = React.useCallback(
    (patch: FilterPatch) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === "") next.delete(key);
        else next.set(key, value);
      }
      const qs = next.toString();
      startTransition(() => {
        router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
      });
    },
    [pathname, router, searchParams]
  );

  const applyView = React.useCallback(
    (params: Record<string, string>) => {
      const qs = new URLSearchParams(params).toString();
      startTransition(() => {
        router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
      });
    },
    [pathname, router]
  );

  const currentParams = React.useMemo(
    () => Object.fromEntries(searchParams.entries()),
    [searchParams]
  );

  /**
   * Run a mutation with its optimistic patch. Everything happens inside one
   * transition so the optimistic state survives until the refreshed server data
   * (or the failure) lands.
   */
  const listKey = infinite?.queryKey;
  const mutate = React.useCallback(
    (
      action: OptimisticAction,
      run: (options?: typeof NO_REFETCH) => Promise<{ success: boolean }>,
      successMessage?: string
    ) => {
      if (listKey) {
        // The table patches the rows in its cached pages and keeps them there
        // (Linear-style) instead of refetching the list; everything else
        // refetches as after any mutation.
        void (async () => {
          // An in-flight refetch would overwrite the patch with older rows.
          await queryClient.cancelQueries({ queryKey: listKey });
          patchInfiniteRows(queryClient, listKey, (row) => {
            if (!action.ids.includes(row.id)) return row;
            return action.type === "remove"
              ? null
              : { ...row, ...action.changes };
          });
          let succeeded = false;
          try {
            succeeded = (await run(NO_REFETCH)).success;
          } catch (error) {
            console.error("Issue update failed:", error);
          }
          if (!succeeded) {
            toast.error(t("updateFailed"));
            // Drop the optimistic patch by reloading the real rows.
            await queryClient.invalidateQueries({ queryKey: listKey });
            return;
          }
          if (successMessage) toast.success(successMessage);
          await refetchBesidesIssueList(queryClient);
        })();
        return;
      }
      startTransition(async () => {
        applyOptimistic(action);
        const result = await run();
        if (!result.success) {
          toast.error(t("updateFailed"));
          return;
        }
        if (successMessage) toast.success(successMessage);
      });
    },
    [applyOptimistic, listKey, queryClient, t]
  );

  const onStatusChange = React.useCallback(
    (id: string, status: Status) =>
      mutate(
        { type: "patch", ids: [id], changes: { status } },
        (o) => setIssueStatus(id, status, o),
        t("statusUpdated")
      ),
    [mutate, t]
  );

  const onPriorityChange = React.useCallback(
    (id: string, priority: Priority) =>
      mutate({ type: "patch", ids: [id], changes: { priority } }, (o) =>
        updateIssue(id, { priority }, o)
      ),
    [mutate]
  );

  const assigneeChanges = React.useCallback(
    (assigneeId: string | null): Partial<GlobalIssue> => ({
      assigneeId,
      assignee: assigneeId
        ? (usersById[assigneeId] ?? { id: assigneeId, name: "", image: null })
        : null,
    }),
    [usersById]
  );

  const onAssigneeChange = React.useCallback(
    (id: string, assigneeId: string | null) =>
      mutate(
        { type: "patch", ids: [id], changes: assigneeChanges(assigneeId) },
        (o) => updateIssue(id, { assigneeId }, o)
      ),
    [mutate, assigneeChanges]
  );

  const onBulkAssignee = React.useCallback(
    (ids: string[], assigneeId: string | null, clearSelection: () => void) => {
      clearSelection();
      mutate(
        { type: "patch", ids, changes: assigneeChanges(assigneeId) },
        (o) => bulkSetAssignee(ids, assigneeId, o),
        t("assigneeUpdated")
      );
    },
    [mutate, assigneeChanges, t]
  );

  const onBulkStatus = React.useCallback(
    (ids: string[], status: Status, clearSelection: () => void) => {
      clearSelection();
      mutate(
        { type: "patch", ids, changes: { status } },
        (o) => bulkSetStatus(ids, status, o),
        t("statusUpdated")
      );
    },
    [mutate, t]
  );

  const onBulkDelete = React.useCallback(
    async (ids: string[], clearSelection: () => void) => {
      const ok = await dialog.confirm({
        title: t("bulkDeleteTitle"),
        description: t("bulkDeleteDescription", { count: ids.length }),
        confirmText: tCommon("delete"),
        cancelText: tCommon("cancel"),
        destructive: true,
      });
      if (!ok) return;
      clearSelection();
      mutate(
        { type: "remove", ids },
        (o) => bulkDeleteIssues(ids, o),
        t("bulkDeleted")
      );
    },
    [dialog, mutate, t, tCommon]
  );

  const columns = React.useMemo<DataTableColumnDef<GlobalIssue>[]>(
    () => [
      {
        id: "key",
        accessorFn: (i) => shownKey(i),
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("columnKey")} />
        ),
        cell: ({ row }) => (
          <Link
            href={issueHref(row.original)}
            title={shownKey(row.original)}
            className="font-mono text-sm text-muted-foreground hover:text-foreground hover:underline"
          >
            {shownKey(row.original)}
          </Link>
        ),
        enableHiding: false,
        meta: {
          headClassName: "w-32",
          cellClassName: "truncate",
          label: t("columnKey"),
        },
      },
      {
        id: "title",
        accessorKey: "title",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("columnTitle")} />
        ),
        cell: ({ row }) => (
          <span className="flex min-w-0 items-center gap-2 font-medium">
            <TypeIcon type={row.original.type} />
            <Link
              href={issueHref(row.original)}
              title={row.original.title}
              className="truncate hover:underline"
            >
              {row.original.title}
            </Link>
            <LabelChips
              labels={row.original.labels}
              max={2}
              className="inline-flex shrink-0 items-center gap-1"
            />
          </span>
        ),
        enableHiding: false,
        // No width of its own: the title takes what the fixed columns leave.
        // min-w-80 is the floor in an auto layout; under table-fixed the
        // table's min width below holds it.
        meta: {
          headClassName: "min-w-80",
          cellClassName: "overflow-hidden",
          label: t("columnTitle"),
        },
      },
      {
        id: "project",
        accessorFn: (i) => i.project.name,
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("columnProject")} />
        ),
        cell: ({ row }) => (
          <Link
            href={`/${row.original.project.key}`}
            title={row.original.project.name}
            className="text-sm text-muted-foreground hover:underline"
          >
            {row.original.project.name}
          </Link>
        ),
        meta: {
          headClassName: "hidden w-28 2xl:table-cell",
          cellClassName: "hidden truncate 2xl:table-cell",
          label: t("columnProject"),
        },
      },
      {
        id: "status",
        accessorKey: "status",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("columnStatus")} />
        ),
        cell: ({ row }) => (
          <StatusSelect
            variant="cell"
            value={row.original.status}
            onChange={(s) => onStatusChange(row.original.id, s)}
          />
        ),
        meta: {
          headClassName: "w-32",
          cellClassName: "px-1",
          label: t("columnStatus"),
        },
      },
      {
        id: "priority",
        accessorKey: "priority",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("columnPriority")} />
        ),
        cell: ({ row }) => (
          <PrioritySelect
            variant="cell"
            value={row.original.priority}
            onChange={(p) => onPriorityChange(row.original.id, p)}
          />
        ),
        meta: {
          headClassName: "w-32",
          cellClassName: "px-1",
          label: t("columnPriority"),
        },
      },
      {
        id: "assignee",
        accessorFn: (i) => i.assignee?.name ?? "",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("columnAssignee")} />
        ),
        cell: ({ row }) => (
          <AssigneeSelect
            variant="cell"
            users={assignableIn(users, [row.original.project.id])}
            value={row.original.assignee?.id ?? null}
            onChange={(a) => onAssigneeChange(row.original.id, a)}
          />
        ),
        meta: {
          headClassName: "w-32",
          cellClassName: "px-1",
          label: t("columnAssignee"),
        },
      },
      {
        id: "createdAt",
        accessorKey: "createdAt",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("columnCreated")} />
        ),
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground">
            <RelativeTime date={row.original.createdAt} />
          </span>
        ),
        meta: {
          headClassName: "hidden w-28 2xl:table-cell",
          cellClassName: "hidden truncate 2xl:table-cell",
          label: t("columnCreated"),
        },
      },
      {
        id: "updatedAt",
        accessorKey: "updatedAt",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title={t("columnUpdated")} />
        ),
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground">
            <RelativeTime date={row.original.updatedAt} />
          </span>
        ),
        meta: {
          headClassName: "hidden w-28 2xl:table-cell",
          cellClassName: "hidden truncate 2xl:table-cell",
          label: t("columnUpdated"),
        },
      },
    ],
    [onAssigneeChange, onPriorityChange, onStatusChange, t, users]
  );

  const renderEmpty = (className?: string) => (
    <Empty className={className}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <CircleDot />
        </EmptyMedia>
        <EmptyTitle>{t("empty")}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );

  const isBoard = filters.view === "board";
  const boardTruncated = isBoard && total > BOARD_LIMIT;

  // In the table view this goes into the table's own toolbar row, so the
  // filters and the columns menu share one line instead of stacking two bars
  // above the rows. The board has no such row and wraps it itself.
  const filterBar = (
    <IssuesFilterBar
      filters={filters}
      onChange={setParams}
      projects={projects}
      labels={allLabels}
      users={users}
      leading={
        <IssuesSavedViews
          views={savedViews}
          currentParams={currentParams}
          onApply={applyView}
        />
      }
    />
  );

  return (
    <div className="flex flex-1 min-h-0 flex-col gap-3">
      {isBoard && (
        <div className="shrink-0 flex flex-wrap items-center gap-2">
          {filterBar}
        </div>
      )}

      {boardTruncated && (
        <p
          role="status"
          className="shrink-0 rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground"
        >
          {t("boardTruncated", { shown: BOARD_LIMIT, total })}
        </p>
      )}

      {isBoard ? (
        // The board has no bounded height of its own, so it gets the scroll
        // container here; columns grow and this wrapper scrolls.
        <div
          aria-busy={isPending || undefined}
          className={`flex-1 min-h-0 overflow-y-auto transition-opacity ${
            isPending ? "opacity-60" : ""
          }`}
        >
          {rows.length === 0 ? (
            renderEmpty("border border-dashed")
          ) : (
            <IssueBoard
              showProject
              issues={rows.map((i) => ({
                id: i.id,
                number: i.number,
                title: i.title,
                status: i.status,
                type: i.type,
                priority: i.priority,
                keyPrefix: i.project.key,
                jiraKey: i.jiraKey,
                jiraStatusName: i.jiraStatusName,
                projectName: i.project.name,
                envName: i.environment
                  ? stripProjectPrefix(i.environment.name, i.project.name)
                  : null,
                assignee: i.assignee,
                labels: i.labels,
              }))}
              onStatusChange={onStatusChange}
              swimlane={(filters.group as Swimlane) ?? "none"}
            />
          )}
        </div>
      ) : (
        <DataTable
          fillHeight
          dense
          // Below 2xl the fixed columns (select, key, status, priority,
          // assignee) take 34.5rem; + 20rem keeps the title at least 20rem
          // (narrower screens scroll the table instead of squeezing it). At
          // 1280px with the sidebar open that leaves 50+ title characters,
          // which is why Project, Created and Updated only join from 2xl.
          tableClassName="table-fixed min-w-[54.5rem]"
          toolbar={filterBar}
          label={t("globalTitle")}
          columns={columns}
          // Two relative timestamps in a row is one too many: "Updated" is the
          // default sort, so "Created" starts hidden and stays one click away.
          initialColumnVisibility={{ createdAt: false }}
          data={rows}
          getRowId={(i) => i.id}
          urlKey={TABLE_URL_KEY}
          initialSorting={DEFAULT_SORTING}
          // Server mode: the rows are the loaded cursor pages.
          infinite={{
            total,
            hasNextPage: infinite?.hasNextPage ?? false,
            isFetchingNextPage: infinite?.isFetchingNextPage ?? false,
            isError: infinite?.isError ?? false,
            fetchNextPage: infinite?.fetchNextPage ?? (() => {}),
          }}
          // The toolbar's filters live outside the table's own params.
          resetKey={JSON.stringify(filters)}
          countLabel={(count) => t("count", { count })}
          isPending={isPending}
          emptyState={renderEmpty()}
          renderCard={(issue) => (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <TypeIcon type={issue.type} />
                <Link
                  href={issueHref(issue)}
                  className="font-mono text-sm text-muted-foreground"
                >
                  {shownKey(issue)}
                </Link>
              </div>
              <Link href={issueHref(issue)} className="font-medium">
                {issue.title}
              </Link>
              <LabelChips labels={issue.labels} max={3} />
              <div className="flex flex-wrap items-center gap-2">
                <StatusSelect
                  variant="compact"
                  value={issue.status}
                  onChange={(s) => onStatusChange(issue.id, s)}
                />
                <PrioritySelect
                  variant="compact"
                  value={issue.priority}
                  onChange={(p) => onPriorityChange(issue.id, p)}
                />
                <AssigneeSelect
                  variant="compact"
                  className="max-w-40"
                  users={assignableIn(users, [issue.project.id])}
                  value={issue.assignee?.id ?? null}
                  onChange={(a) => onAssigneeChange(issue.id, a)}
                />
              </div>
            </div>
          )}
          bulkActions={(ids, clearSelection) => (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={<Button variant="outline" size="sm" />}
                >
                  {t("bulkStatus")}
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {STATUSES.map((s) => (
                    <DropdownMenuItem
                      key={s}
                      onClick={() => onBulkStatus(ids, s, clearSelection)}
                    >
                      {t(`status.${s}`)}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <PersonPicker
                people={assignableIn(
                  users,
                  rows
                    .filter((i) => ids.includes(i.id))
                    .map((i) => i.project.id)
                )}
                actionLabel={t("bulkAssignee")}
                noneLabel={t("unassigned")}
                onChange={(a) => onBulkAssignee(ids, a, clearSelection)}
              />
              <Button
                variant="outline"
                size="sm"
                className="text-destructive"
                onClick={() => onBulkDelete(ids, clearSelection)}
              >
                <Trash2 className="size-4" />
                {tCommon("delete")}
              </Button>
            </>
          )}
        />
      )}
    </div>
  );
}
