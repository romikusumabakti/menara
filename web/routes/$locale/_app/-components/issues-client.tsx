import {
  useQueryClient,
  useSuspenseInfiniteQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  CircleDot,
  LayoutGrid,
  List,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { useDialog } from "@/components/dialog-provider";
import { IssueCreateDialog } from "@/components/issue-create-dialog";
import { issueTableColumns } from "@/components/issue-table-columns";
import {
  type AssignableUser,
  IssueBoard,
  type IssueType,
  type Priority,
  STATUSES,
  type Status,
  type Swimlane,
} from "@/components/issues-board";
import { PageHeader } from "@/components/page-header";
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
import { usePathname, useRouter, useSearchParams } from "@/i18n/navigation";
import {
  resolveStatusFilter,
  STATUS_ALL,
  TABLE_URL_KEY,
} from "@/lib/issue-query";
import { matchesIssueSearch } from "@/lib/issue-search";
import type { UserRef } from "@/lib/types";
import {
  bulkDeleteIssues,
  bulkSetAssignee,
  bulkSetStatus,
  editInfiniteIssues,
  type GlobalIssue,
  type IssueListEdit,
  listAllIssuesInfiniteQuery,
  listIssuesQuery,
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

/** The board's statuses for the `status` URL param (open + in progress by default). */
export const boardStatuses = (status: string | undefined) =>
  resolveStatusFilter(status, "table") ?? undefined;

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
  const setParams = React.useCallback(
    (patch: Record<string, string | null>) => {
      router.replace(searchHref(pathname, searchParams, patch), {
        scroll: false,
      });
    },
    [pathname, router, searchParams]
  );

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
      <Select
        value={statusFilterValue(search.status)}
        onValueChange={(v) =>
          router.replace(
            statusFilterHref(pathname, searchParams, v ?? ACTIVE_ITEM),
            { scroll: false }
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
        <div className="flex rounded-md border p-0.5">
          <Button
            type="button"
            variant={isBoard ? "ghost" : "secondary"}
            size="sm"
            className="h-7 px-2"
            onClick={() => setParams({ view: null })}
            aria-label={t("viewTable")}
          >
            <List className="size-4" />
          </Button>
          <Button
            type="button"
            variant={isBoard ? "secondary" : "ghost"}
            size="sm"
            className="h-7 px-2"
            onClick={() => setParams({ view: "board" })}
            aria-label={t("viewBoard")}
          >
            <LayoutGrid className="size-4" />
          </Button>
        </div>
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
      <div className="flex flex-1 min-h-0 flex-col gap-4">
        {isBoard ? (
          <>
            <div className="shrink-0">{toolbar}</div>
            <ProjectIssuesBoard
              projectId={projectId}
              projectKey={projectKey}
              status={search.status}
              q={urlQuery}
              swimlane={swimlane}
            />
          </>
        ) : (
          <ProjectIssuesTable
            projectId={projectId}
            projectKey={projectKey}
            users={users}
            search={search}
            toolbar={toolbar}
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
}: {
  projectId: string;
  projectKey: string;
  users: AssignableUser[];
  search: ProjectIssuesSearch;
  toolbar: React.ReactNode;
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

  const columns = React.useMemo(
    () =>
      issueTableColumns({
        t,
        // One project: Environment instead of Project, and the secondary
        // columns (Environment, Created) from xl as this table always had.
        showEnvironment: true,
        secondaryFrom: "xl",
        usersFor: () => users,
        onStatusChange: (id, status) =>
          edit(
            { type: "patch", ids: [id], changes: { status } },
            (o) => setIssueStatus(id, status, o),
            t("statusUpdated")
          ),
        onPriorityChange: (id, priority: Priority) =>
          edit({ type: "patch", ids: [id], changes: { priority } }, (o) =>
            updateIssue(id, { priority }, o)
          ),
        onAssigneeChange: (id, assigneeId) =>
          edit(
            { type: "patch", ids: [id], changes: assigneeChanges(assigneeId) },
            (o) => updateIssue(id, { assigneeId }, o)
          ),
      }),
    [assigneeChanges, edit, t, users]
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
            <Trash2 className="size-4" />
            {tCommon("delete")}
          </Button>
        </>
      )}
    />
  );
}

/**
 * The board: every issue of the chosen statuses (its columns need them all),
 * narrowed in the browser by the same search the server runs for the table.
 */
function ProjectIssuesBoard({
  projectId,
  projectKey,
  status,
  q,
  swimlane,
}: {
  projectId: string;
  projectKey: string;
  status: string | undefined;
  q: string;
  swimlane: Swimlane;
}) {
  const t = useTranslations("issues");
  const queryClient = useQueryClient();
  const options = listIssuesQuery(projectId, boardStatuses(status));
  const issues = useSuspenseQuery(options).data;
  const visible = React.useMemo(
    () => issues.filter((i) => matchesIssueSearch(i, q, projectKey)),
    [issues, q, projectKey]
  );

  async function onStatusChange(id: string, next: Status) {
    const queryKey = options.queryKey;
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData(queryKey, (old) =>
      old?.map((i) => (i.id === id ? { ...i, status: next } : i))
    );
    let succeeded = false;
    try {
      succeeded = (await setIssueStatus(id, next)).success;
    } catch (error) {
      console.error("Issue update failed:", error);
    }
    if (!succeeded) {
      toast.error(t("updateFailed"));
      await queryClient.invalidateQueries({ queryKey });
      return;
    }
    toast.success(t("statusUpdated"));
  }

  if (visible.length === 0) {
    return <IssuesEmpty className="shrink-0 flex-none border border-dashed" />;
  }
  return (
    // A bounded flex column the board fills; the board does its own
    // scrolling (per column, or one scroll for swimlanes).
    <div className="flex flex-1 min-h-0 flex-col">
      <IssueBoard
        issues={visible.map((i) => ({
          id: i.id,
          number: i.number,
          title: i.title,
          status: i.status as Status,
          type: i.type as IssueType,
          priority: i.priority as Priority,
          keyPrefix: projectKey,
          jiraKey: i.jiraKey,
          jiraStatusName: i.jiraStatusName,
          envName: i.environment ? i.environment.name : null,
          assignee: i.assignee,
          labels: i.labels,
        }))}
        onStatusChange={onStatusChange}
        swimlane={swimlane}
      />
    </div>
  );
}
