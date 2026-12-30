import {
  type QueryKey,
  useQuery,
  useQueryClient,
  useSuspenseInfiniteQuery,
} from "@tanstack/react-query";
import { CircleDot, Trash } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { useDialog } from "@/components/dialog-provider";
import { IssueRowMenu } from "@/components/issue-row-menu";
import {
  issueHref,
  issueTableColumns,
  shownKey,
} from "@/components/issue-table-columns";
import {
  type AssignableUser,
  AssigneeSelect,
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
import { PagedIssueBoard } from "@/components/paged-issue-board";
import { PersonPicker } from "@/components/person-picker";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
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
import { tableToolbarClass } from "@/components/ui/table";
import {
  Link,
  usePathname,
  useRouter,
  useSearchParams,
} from "@/i18n/navigation";
import { TABLE_URL_KEY } from "@/lib/issue-query";
import type { UserRef } from "@/lib/types";
import type { NO_REFETCH } from "@/web/api/client";
import {
  bulkDeleteIssues,
  bulkSetAssignee,
  bulkSetStatus,
  editInfiniteIssues,
  type GlobalIssue,
  getJiraStatusMapsQuery,
  type IssueListEdit,
  type IssueQuery,
  jiraStatusChanges,
  listAllIssuesInfiniteQuery,
  setIssueStatus,
  toBoardQuery,
  updateIssue,
} from "@/web/api/issues";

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

/**
 * The board view: the toolbar's filters (but the status: the columns are the
 * statuses) over per-status columns that page on their own.
 */
export function GlobalIssuesBoard({
  query,
  ...props
}: ListProps & { query: IssueQuery }) {
  const { filterBar, isPending } = useIssueToolbar(props);
  return (
    <div className="flex flex-1 min-h-0 flex-col gap-3">
      <div data-slot="table-toolbar" className={tableToolbarClass}>
        {filterBar}
      </div>
      {/* A bounded flex column the board fills; the board does its own
          scrolling (per column, or one scroll for swimlanes). */}
      <div
        aria-busy={isPending || undefined}
        className={`flex flex-1 min-h-0 flex-col transition-opacity ${
          isPending ? "opacity-60" : ""
        }`}
      >
        <PagedIssueBoard
          showProject
          query={toBoardQuery(query)}
          swimlane={(props.filters.group as Swimlane) ?? "none"}
          empty={<IssuesEmpty className="border border-dashed" />}
        />
      </div>
    </div>
  );
}

function IssuesEmpty({ className }: { className?: string }) {
  const t = useTranslations("issues");
  return (
    <Empty className={className}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <CircleDot />
        </EmptyMedia>
        <EmptyTitle>{t("empty")}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );
}

/**
 * The toolbar both views share: filters and saved views, all of them URL
 * params (the page's loader reads them). `isPending` covers the navigation.
 */
function useIssueToolbar({
  users,
  allLabels,
  projects,
  savedViews,
  filters,
}: ListProps) {
  // next/navigation (not the localized wrapper): these calls rewrite the query
  // of the path we are already on, which is locale-prefixed already. The
  // localized `Link` is still used for hrefs that need the prefix added.
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [isPending, startTransition] = React.useTransition();

  /**
   * Apply a patch to the URL query — the single entry point for every filter,
   * because the query string is what the server reads to build the page.
   */
  const patchedHref = React.useCallback(
    (patch: FilterPatch) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === "") next.delete(key);
        else next.set(key, value);
      }
      const qs = next.toString();
      return qs ? `${pathname}?${qs}` : pathname;
    },
    [pathname, searchParams]
  );
  // The transition holds the navigation's promise, so `isPending` lasts until
  // the new rows are on screen.
  const navigate = React.useCallback(
    (href: string) => {
      const navigation = router.replace(href, { scroll: false });
      startTransition(() => navigation);
      return navigation;
    },
    [router]
  );
  const setParams = React.useCallback(
    (patch: FilterPatch) => navigate(patchedHref(patch)),
    [navigate, patchedHref]
  );
  const preload = React.useCallback(
    (patch: FilterPatch) => router.prefetch(patchedHref(patch)),
    [router, patchedHref]
  );

  const applyView = React.useCallback(
    (params: Record<string, string>) => {
      const qs = new URLSearchParams(params).toString();
      void navigate(qs ? `${pathname}?${qs}` : pathname);
    },
    [navigate, pathname]
  );

  const currentParams = React.useMemo(
    () => Object.fromEntries(searchParams.entries()),
    [searchParams]
  );

  const filterBar = (
    <IssuesFilterBar
      filters={filters}
      onChange={setParams}
      onPreload={preload}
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
  return { filterBar, isPending };
}

type InfiniteList = {
  queryKey: QueryKey;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isError: boolean;
  fetchNextPage: () => void;
};

function GlobalIssuesClient({
  issues: rows,
  total,
  infinite,
  ...listProps
}: ListProps & {
  /** The loaded rows, already filtered and sorted by the server. */
  issues: GlobalIssue[];
  /** Rows matching the filters on the server — the toolbar's count. */
  total: number;
  /** The table's cursor-paged list. */
  infinite: InfiniteList;
}) {
  const { users, filters } = listProps;
  const queryClient = useQueryClient();
  const t = useTranslations("issues");
  const tCommon = useTranslations("common");
  const dialog = useDialog();
  const { filterBar, isPending } = useIssueToolbar(listProps);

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

  /**
   * Run a mutation with its patch: the table patches the rows in its cached
   * pages and keeps them there (Linear-style) instead of refetching the list;
   * everything else refetches as after any mutation.
   */
  const listKey = infinite.queryKey;
  const mutate = React.useCallback(
    (
      action: IssueListEdit,
      run: (options?: typeof NO_REFETCH) => Promise<{ success: boolean }>,
      successMessage?: string
    ) => {
      void editInfiniteIssues(queryClient, listKey, action, run, {
        failed: () => toast.error(t("updateFailed")),
        succeeded: successMessage
          ? () => toast.success(successMessage)
          : undefined,
      });
    },
    [listKey, queryClient, t]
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

  // Synced rows of a project whose link pushes pick a Jira status, as on
  // the issue page.
  const jiraStatusMaps = useQuery(getJiraStatusMapsQuery()).data;
  const onJiraStatusChange = React.useCallback(
    (id: string, jiraStatusId: string, projectId: string) => {
      const map = jiraStatusMaps?.[projectId];
      mutate(
        {
          type: "patch",
          ids: [id],
          changes: jiraStatusChanges(map, jiraStatusId),
        },
        (o) => updateIssue(id, { jiraStatusId }, o),
        t("statusUpdated")
      );
    },
    [jiraStatusMaps, mutate, t]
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

  const columns = React.useMemo(
    () =>
      issueTableColumns({
        t,
        showProject: true,
        usersFor: (issue) => assignableIn(users, [issue.project.id]),
        onStatusChange,
        onPriorityChange,
        onAssigneeChange,
        jiraStatusMaps,
        onJiraStatusChange,
      }),
    [
      jiraStatusMaps,
      onAssigneeChange,
      onJiraStatusChange,
      onPriorityChange,
      onStatusChange,
      t,
      users,
    ]
  );

  // The filters go into the table's own toolbar row, so the filters and the
  // columns menu share one line instead of stacking two bars above the rows.
  return (
    <div className="flex flex-1 min-h-0 flex-col gap-3">
      <DataTable
        fillHeight
        dense
        // Below @7xl/page the fixed columns (select, key, status, priority,
        // assignee) take 34.5rem; + 20rem keeps the title at least 20rem
        // (narrower screens scroll the table instead of squeezing it). At
        // 1280px with the sidebar open that leaves 50+ title characters,
        // which is why Project, Created and Updated only join on an
        // 80rem page.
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
          hasNextPage: infinite.hasNextPage,
          isFetchingNextPage: infinite.isFetchingNextPage,
          isError: infinite.isError,
          fetchNextPage: infinite.fetchNextPage,
        }}
        // The toolbar's filters live outside the table's own params.
        resetKey={JSON.stringify(filters)}
        countLabel={(count) => t("count", { count })}
        isPending={isPending}
        emptyState={<IssuesEmpty />}
        rowMenu={(issue) => (
          <IssueRowMenu
            issue={issue}
            statusMap={jiraStatusMaps?.[issue.projectId]}
            onStatusChange={onStatusChange}
            onJiraStatusChange={onJiraStatusChange}
          />
        )}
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
                rows.filter((i) => ids.includes(i.id)).map((i) => i.project.id)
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
              <Trash className="size-4" />
              {tCommon("delete")}
            </Button>
          </>
        )}
      />
    </div>
  );
}
