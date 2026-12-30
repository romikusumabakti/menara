import {
  useQuery,
  useQueryClient,
  useSuspenseInfiniteQuery,
} from "@tanstack/react-query";
import { CircleDot, Plus, Search, Trash } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { useDialog } from "@/components/dialog-provider";
import { IssueCreateDialog } from "@/components/issue-create-dialog";
import { IssueRowMenu } from "@/components/issue-row-menu";
import { issueTableColumns } from "@/components/issue-table-columns";
import {
  type IssueView,
  IssueViewToggle,
} from "@/components/issue-view-toggle";
import {
  type AssignableUser,
  type Priority,
  STATUSES,
  type Status,
  type Swimlane,
} from "@/components/issues-board";
import { PageHeader } from "@/components/page-header";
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
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { tableToolbarClass } from "@/components/ui/table";
import { usePathname, useRouter, useSearchParams } from "@/i18n/navigation";
import { STATUS_ALL, TABLE_URL_KEY } from "@/lib/issue-query";
import type { UserRef } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  bulkDeleteIssues,
  bulkSetAssignee,
  bulkSetStatus,
  editInfiniteIssues,
  type GlobalIssue,
  getJiraStatusMapsQuery,
  type IssueListEdit,
  jiraStatusChanges,
  listAllIssuesInfiniteQuery,
  projectBoardQuery,
  projectIssueQuery,
  setIssueStatus,
  updateIssue,
} from "@/web/api/issues";

const ACTIVE_ITEM = "active";
const SEARCH_DEBOUNCE_MS = 300;

/** What the table's server sorts by when the URL says nothing. */
const DEFAULT_SORTING = [{ id: "updatedAt", desc: true }];

/**
 * The page's URL: the shared toolbar's search (`q`), `status` and `view`,
 * plus the table's sort (`iss_s`/`iss_d`, written by the table itself).
 */
export type ProjectIssuesSearch = {
  q?: string;
  status?: string;
  view?: string;
  iss_s?: string;
  iss_d?: string;
};

/** The menu value for the raw `status` param; junk falls back to the default. */
function statusFilterValue(status: string | undefined) {
  return status === STATUS_ALL ||
    (STATUSES as readonly string[]).includes(status ?? "")
    ? (status as string)
    : ACTIVE_ITEM;
}

/**
 * The href of a status filter choice: `status` set (or dropped for the
 * default), every other param (search, view, the table's sort) kept.
 */
export function statusFilterHref(
  pathname: string,
  search: URLSearchParams,
  value: string
): string {
  return searchHref(pathname, search, {
    status: value === ACTIVE_ITEM ? null : value,
  });
}

/** `search` with `patch` applied (`null` drops a param), as an href. */
function searchHref(
  pathname: string,
  search: URLSearchParams,
  patch: Record<string, string | null>
): string {
  const next = new URLSearchParams(search);
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) next.delete(key);
    else next.set(key, value);
  }
  const query = next.toString();
  return query ? `${pathname}?${query}` : pathname;
}

export function IssuesClient({
  projectId,
  projectKey,
  currentEnvironmentId,
  canCreate,
  users,
  search,
  title,
  subtitle,
}: {
  title: string;
  subtitle: string;
  projectId: string;
  projectKey: string;
  currentEnvironmentId: string;
  /** May the caller create issues here (the project role's `issue: write`)? */
  canCreate: boolean;
  users: AssignableUser[];
  /** The page's URL params; the table and the board read the same ones. */
  search: ProjectIssuesSearch;
}) {
  const t = useTranslations("issues");
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [createOpen, setCreateOpen] = React.useState(false);
  const [swimlane, setSwimlane] = React.useState<Swimlane>("none");
  const isBoard = search.view === "board";

  // Toolbar choices are URL params, so table and board share them and the
  // loader fetches what they ask for. Other params (the table's sort, the
  // project overview's `tab`) are kept.
  // The transition holds the navigation's promise, so `isPending` lasts until
  // the new rows are on screen.
  const [isPending, startTransition] = React.useTransition();
  const navigate = React.useCallback(
    (href: string) => {
      const navigation = router.replace(href, { scroll: false });
      startTransition(() => navigation);
      return navigation;
    },
    [router]
  );
  const setParams = React.useCallback(
    (patch: Record<string, string | null>) =>
      navigate(searchHref(pathname, searchParams, patch)),
    [navigate, pathname, searchParams]
  );
  const viewHref = (view: IssueView) =>
    searchHref(pathname, searchParams, {
      view: view === "board" ? "board" : null,
    });

  // The box stays responsive per keystroke; the URL (and the server query)
  // follows once typing pauses.
  const urlQuery = search.q ?? "";
  const [query, setQuery] = React.useState(urlQuery);
  // Re-sync when the URL changes from outside the box (the back button).
  React.useEffect(() => setQuery(urlQuery), [urlQuery]);
  React.useEffect(() => {
    if (query === urlQuery) return;
    const id = setTimeout(
      () => setParams({ q: query.trim() || null }),
      SEARCH_DEBOUNCE_MS
    );
    return () => clearTimeout(id);
  }, [query, urlQuery, setParams]);

  const toolbar = (
    <div className="flex flex-1 flex-col gap-2 sm:flex-row sm:items-center">
      <div className="relative max-w-sm flex-1">
        <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("searchPlaceholder")}
          className="ps-9"
          aria-label={t("searchPlaceholder")}
        />
      </div>
      {/* The board's columns are the statuses, so it has no status filter. */}
      {isBoard ? null : (
        <Select
          value={statusFilterValue(search.status)}
          onValueChange={(v) =>
            void navigate(
              statusFilterHref(pathname, searchParams, v ?? ACTIVE_ITEM)
            )
          }
        >
          <SelectTrigger className="w-44" aria-label={t("filterStatus")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ACTIVE_ITEM}>{t("statusActive")}</SelectItem>
            <SelectItem value={STATUS_ALL}>{t("allStatuses")}</SelectItem>
            {STATUSES.map((s) => (
              <SelectItem key={s} value={s}>
                {t(`status.${s}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <div className="flex items-center gap-2 sm:ms-auto">
        {isBoard ? (
          <Select
            value={swimlane}
            onValueChange={(v) => setSwimlane((v ?? "none") as Swimlane)}
          >
            <SelectTrigger className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">{t("groupNone")}</SelectItem>
              <SelectItem value="assignee">{t("groupAssignee")}</SelectItem>
            </SelectContent>
          </Select>
        ) : null}
        <IssueViewToggle
          view={isBoard ? "board" : "table"}
          onChange={(view) => navigate(viewHref(view))}
          onPreload={(view) => router.prefetch(viewHref(view))}
        />
      </div>
    </div>
  );

  return (
    <>
      <PageHeader
        title={title}
        subtitle={subtitle}
        action={
          canCreate ? (
            <Button onClick={() => setCreateOpen(true)}>
              <Plus className="size-4" />
              {t("new")}
            </Button>
          ) : undefined
        }
      />
      {/* `flex-1 min-h-0` so the list scrolls inside this region instead of
          growing the page — the toolbar stays put while the rows move. */}
      <div className="flex flex-1 min-h-0 flex-col gap-3">
        {isBoard ? (
          <>
            <div data-slot="table-toolbar" className={tableToolbarClass}>
              {toolbar}
            </div>
            <div
              aria-busy={isPending || undefined}
              className={cn(
                "flex min-h-0 flex-1 flex-col transition-opacity",
                isPending && "opacity-60"
              )}
            >
              <PagedIssueBoard
                query={projectBoardQuery(projectId, search)}
                swimlane={swimlane}
                empty={
                  <IssuesEmpty className="shrink-0 flex-none border border-dashed" />
                }
              />
            </div>
          </>
        ) : (
          <ProjectIssuesTable
            projectId={projectId}
            projectKey={projectKey}
            users={users}
            search={search}
            toolbar={toolbar}
            isPending={isPending}
          />
        )}

        {canCreate ? (
          <IssueCreateDialog
            open={createOpen}
            onOpenChange={setCreateOpen}
            projectId={projectId}
            projectKey={projectKey}
            defaultEnvironmentId={currentEnvironmentId}
          />
        ) : null}
      </div>
    </>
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
        <EmptyDescription>{t("emptyDescription")}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

/**
 * The table: the server's query over this project (search, status and sort
 * from the URL), one cursor page at a time as the list scrolls.
 */
function ProjectIssuesTable({
  projectId,
  projectKey,
  users,
  search,
  toolbar,
  isPending,
}: {
  projectId: string;
  projectKey: string;
  users: AssignableUser[];
  search: ProjectIssuesSearch;
  toolbar: React.ReactNode;
  /** A toolbar change is loading: the rows fade until it lands. */
  isPending: boolean;
}) {
  const t = useTranslations("issues");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const dialog = useDialog();
  const queryClient = useQueryClient();
  const query = projectIssueQuery(projectId, search);
  const options = listAllIssuesInfiniteQuery(query);
  const listKey = options.queryKey;
  const list = useSuspenseInfiniteQuery(options);
  const rows = React.useMemo(
    () => list.data.pages.flatMap((page) => page.rows),
    [list.data.pages]
  );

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

  // Edits patch the loaded rows in place (Linear-style): a row stays where it
  // is until the list refetches; a failure reloads the real rows.
  const edit = React.useCallback(
    (
      change: IssueListEdit,
      run: Parameters<typeof editInfiniteIssues>[3],
      successMessage?: string
    ) => {
      void editInfiniteIssues(queryClient, listKey, change, run, {
        failed: () => toast.error(t("updateFailed")),
        succeeded: successMessage
          ? () => toast.success(successMessage)
          : undefined,
      });
    },
    [queryClient, listKey, t]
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

  // Synced rows pick a Jira status when the project's link pushes, as on the
  // issue page.
  const jiraStatusMaps = useQuery(getJiraStatusMapsQuery()).data;

  const onStatusChange = React.useCallback(
    (id: string, status: Status) =>
      edit(
        { type: "patch", ids: [id], changes: { status } },
        (o) => setIssueStatus(id, status, o),
        t("statusUpdated")
      ),
    [edit, t]
  );
  const onJiraStatusChange = React.useCallback(
    (id: string, jiraStatusId: string) =>
      edit(
        {
          type: "patch",
          ids: [id],
          changes: jiraStatusChanges(jiraStatusMaps?.[projectId], jiraStatusId),
        },
        (o) => updateIssue(id, { jiraStatusId }, o),
        t("statusUpdated")
      ),
    [edit, jiraStatusMaps, projectId, t]
  );

  const columns = React.useMemo(
    () =>
      issueTableColumns({
        t,
        // One project: Environment instead of Project, and the secondary
        // columns (Environment, Created) from xl as this table always had.
        showEnvironment: true,
        secondaryFrom: "xl",
        usersFor: () => users,
        onStatusChange,
        onPriorityChange: (id, priority: Priority) =>
          edit({ type: "patch", ids: [id], changes: { priority } }, (o) =>
            updateIssue(id, { priority }, o)
          ),
        onAssigneeChange: (id, assigneeId) =>
          edit(
            { type: "patch", ids: [id], changes: assigneeChanges(assigneeId) },
            (o) => updateIssue(id, { assigneeId }, o)
          ),
        jiraStatusMaps,
        onJiraStatusChange,
      }),
    [
      assigneeChanges,
      edit,
      jiraStatusMaps,
      onJiraStatusChange,
      onStatusChange,
      t,
      users,
    ]
  );

  async function onBulkDelete(ids: string[], clearSelection: () => void) {
    const ok = await dialog.confirm({
      title: t("bulkDeleteTitle"),
      description: t("bulkDeleteDescription", { count: ids.length }),
      confirmText: tCommon("delete"),
      cancelText: tCommon("cancel"),
      destructive: true,
    });
    if (!ok) return;
    clearSelection();
    edit(
      { type: "remove", ids },
      (o) => bulkDeleteIssues(ids, o),
      t("bulkDeleted")
    );
  }

  return (
    <DataTable
      fillHeight
      dense
      // The fixed columns (select, key, status, priority, assignee) take
      // 34.5rem; + 20rem keeps the title at least 20rem, as on /issues.
      tableClassName="table-fixed min-w-[54.5rem]"
      toolbar={toolbar}
      isPending={isPending}
      label={t("title")}
      columns={columns}
      // "Created" shows as it always did here; "Updated" (the default sort)
      // is one click away in the columns menu.
      initialColumnVisibility={{ updatedAt: false }}
      data={rows}
      getRowId={(i) => i.id}
      urlKey={TABLE_URL_KEY}
      initialSorting={DEFAULT_SORTING}
      infinite={{
        total: list.data.pages[0]?.total ?? rows.length,
        hasNextPage: list.hasNextPage,
        isFetchingNextPage: list.isFetchingNextPage,
        isError: list.isFetchNextPageError,
        fetchNextPage: () => {
          void list.fetchNextPage();
        },
      }}
      // The toolbar's search and status live outside the table's own params.
      resetKey={JSON.stringify([query.q, query.status])}
      rowMenu={(issue) => (
        <IssueRowMenu
          issue={issue}
          statusMap={jiraStatusMaps?.[issue.projectId]}
          onStatusChange={onStatusChange}
          onJiraStatusChange={onJiraStatusChange}
        />
      )}
      keyboardNavigation={{
        onOpen: (issue) => router.push(`/${projectKey}/issues/${issue.number}`),
      }}
      countLabel={(count) => t("count", { count })}
      emptyState={<IssuesEmpty />}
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
                  onClick={() => {
                    clearSelection();
                    edit(
                      { type: "patch", ids, changes: { status: s } },
                      (o) => bulkSetStatus(ids, s, o),
                      t("statusUpdated")
                    );
                  }}
                >
                  {t(`status.${s}`)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <PersonPicker
            people={users}
            actionLabel={t("bulkAssignee")}
            noneLabel={t("unassigned")}
            onChange={(assigneeId) => {
              clearSelection();
              edit(
                { type: "patch", ids, changes: assigneeChanges(assigneeId) },
                (o) => bulkSetAssignee(ids, assigneeId, o),
                t("assigneeUpdated")
              );
            }}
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
  );
}
