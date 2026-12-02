import { CircleDot, LayoutGrid, List, Plus, Search } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { useDialog } from "@/components/dialog-provider";
import { IssueCreateDialog } from "@/components/issue-create-dialog";
import {
  type AssignableUser,
  AssigneeSelect,
  IssueBoard,
  type IssueType,
  type Priority,
  PrioritySelect,
  STATUSES,
  type Status,
  StatusSelect,
  type Swimlane,
  TypeIcon,
} from "@/components/issues-board";
import { LabelChips } from "@/components/label-ui";
import { PersonPicker } from "@/components/person-picker";
import { RelativeTime } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  tableWrapperClass,
} from "@/components/ui/table";
import { TablePager } from "@/components/ui/table-pager";
import { useProjectName } from "@/hooks/use-project-name";
import {
  Link,
  usePathname,
  useRouter,
  useSearchParams,
} from "@/i18n/navigation";
import { issueKey } from "@/lib/issue-key";
import { DEFAULT_PAGE_SIZE, STATUS_ALL } from "@/lib/issue-query";
import { stripProjectPrefix } from "@/lib/nav-path";
import type { UserRef } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { IssueWithMeta } from "@/web/api/issues";
import {
  bulkDeleteIssues,
  bulkSetAssignee,
  bulkSetStatus,
  setIssueStatus,
  updateIssue,
} from "@/web/api/issues";

const ACTIVE_ITEM = "active";

/** The menu value for the raw `status` param; junk falls back to the default. */
function statusFilterValue(status: string | undefined) {
  return status === STATUS_ALL ||
    (STATUSES as readonly string[]).includes(status ?? "")
    ? (status as string)
    : ACTIVE_ITEM;
}

/**
 * The href of a status filter choice: `status` set (or dropped for the
 * default), every other param (the project overview's `tab`) kept.
 */
export function statusFilterHref(
  pathname: string,
  search: URLSearchParams,
  value: string
): string {
  const next = new URLSearchParams(search);
  if (value === ACTIVE_ITEM) next.delete("status");
  else next.set("status", value);
  const query = next.toString();
  return query ? `${pathname}?${query}` : pathname;
}

export function IssuesClient({
  projectId,
  projectKey,
  currentEnvironmentId,
  canCreate,
  users,
  initialIssues,
  status,
}: {
  projectId: string;
  projectKey: string;
  currentEnvironmentId: string;
  /** May the caller create issues here (the project role's `issue: write`)? */
  canCreate: boolean;
  users: AssignableUser[];
  initialIssues: IssueWithMeta[];
  /** The `status` URL param the list was loaded with (unset = open + in progress). */
  status: string | undefined;
}) {
  const t = useTranslations("issues");
  const projectName = useProjectName(projectId);
  const tCommon = useTranslations("common");
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const dialog = useDialog();
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  // Keyboard cursor into the table (j/k move, x select, Enter open). -1 = none.
  const [cursor, setCursor] = React.useState(-1);
  const cursorRef = React.useRef(-1);
  cursorRef.current = cursor;

  // Seed from server data; re-sync whenever the server component re-renders
  // (router.refresh after a mutation) so creator/assignee names resolve.
  const [issues, setIssues] = React.useState(initialIssues);
  React.useEffect(() => setIssues(initialIssues), [initialIssues]);

  // A failed inline edit: drop the optimistic value and refetch in case the
  // failure was the issue changing underneath. The refetch alone can't undo
  // it — unchanged data keeps its identity, so the effect above never fires.
  function revert() {
    setIssues(initialIssues);
    router.refresh();
  }

  const [query, setQuery] = React.useState("");
  const [createOpen, setCreateOpen] = React.useState(false);
  const [view, setView] = React.useState<"table" | "board">("table");
  const [swimlane, setSwimlane] = React.useState<Swimlane>("none");
  // Paging is client-side: the project's issues are already in memory, so a
  // page is a slice. It exists to bound what the browser has to lay out and
  // what the reader has to scan, not to save a round-trip.
  const [pageIndex, setPageIndex] = React.useState(0);
  const [pageSize, setPageSize] = React.useState(DEFAULT_PAGE_SIZE);

  const visible = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return issues.filter((i) => {
      if (!q) return true;
      return (
        i.title.toLowerCase().includes(q) ||
        `${projectKey}-${i.number}`.toLowerCase().includes(q) ||
        (i.jiraKey?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [issues, query, projectKey]);

  // Any change to the filtered set invalidates the page number — page 4 of the
  // old result set is rarely page 4 of the new one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on filter change.
  React.useEffect(() => setPageIndex(0), [query, pageSize]);

  const pageCount = Math.max(1, Math.ceil(visible.length / pageSize));
  const currentPage = Math.min(pageIndex, pageCount - 1);
  // The board draws every column at once, so it shows the whole filtered set;
  // only the table pages.
  const pageRows = React.useMemo(
    () => visible.slice(currentPage * pageSize, (currentPage + 1) * pageSize),
    [visible, currentPage, pageSize]
  );

  // The status filter lives in the URL like on /issues: the server returns only
  // the chosen statuses, so changing it is a navigation, not a client filter.
  // Other params (the project overview's `tab`) are kept.
  function setStatusFilter(value: string) {
    router.replace(statusFilterHref(pathname, searchParams, value), {
      scroll: false,
    });
  }

  async function onStatusChange(id: string, status: Status) {
    setIssues((prev) => prev.map((i) => (i.id === id ? { ...i, status } : i)));
    const result = await setIssueStatus(id, status);
    if (!result.success) {
      toast.error(t("updateFailed"));
      revert();
      return;
    }
    toast.success(t("statusUpdated"));
  }

  async function onAssigneeChange(id: string, assigneeId: string | null) {
    setIssues((prev) =>
      prev.map((i) =>
        i.id === id
          ? {
              ...i,
              assignee: assigneeId
                ? (usersById[assigneeId] ?? {
                    id: assigneeId,
                    name: "",
                    image: null,
                  })
                : null,
            }
          : i
      )
    );
    const result = await updateIssue(id, { assigneeId });
    if (!result.success) {
      toast.error(t("updateFailed"));
      revert();
    }
  }

  async function onPriorityChange(id: string, priority: Priority) {
    setIssues((prev) =>
      prev.map((i) => (i.id === id ? { ...i, priority } : i))
    );
    const result = await updateIssue(id, { priority });
    if (!result.success) {
      toast.error(t("updateFailed"));
      revert();
    }
  }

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

  // Drop the selection whenever the underlying list changes (e.g. after a
  // refresh), so a stale id can't linger in a bulk action.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on data change only.
  React.useEffect(() => setSelected(new Set()), [initialIssues]);

  function toggleSelected(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // "Select all" means the rows on screen — the header checkbox can't promise
  // anything about rows the user hasn't paged to.
  function toggleAll() {
    setSelected((prev) =>
      prev.size === pageRows.length
        ? new Set()
        : new Set(pageRows.map((i) => i.id))
    );
  }

  async function onBulkStatus(status: Status) {
    const ids = [...selected];
    const result = await bulkSetStatus(ids, status);
    if (!result.success) toast.error(t("updateFailed"));
    else toast.success(t("statusUpdated"));
    setSelected(new Set());
  }

  async function onBulkAssignee(assigneeId: string | null) {
    const ids = [...selected];
    const result = await bulkSetAssignee(ids, assigneeId);
    if (!result.success) toast.error(t("updateFailed"));
    else toast.success(t("assigneeUpdated"));
    setSelected(new Set());
  }

  async function onBulkDelete() {
    const ids = [...selected];
    const ok = await dialog.confirm({
      title: t("bulkDeleteTitle"),
      description: t("bulkDeleteDescription", { count: ids.length }),
      confirmText: tCommon("delete"),
      cancelText: tCommon("cancel"),
      destructive: true,
    });
    if (!ok) return;
    const result = await bulkDeleteIssues(ids);
    if (!result.success) toast.error(t("updateFailed"));
    else toast.success(t("bulkDeleted"));
    setSelected(new Set());
  }

  // Keyboard-first navigation of the table (Linear-style). Ignores keys while a
  // form control is focused so typing in the search box isn't hijacked.
  // biome-ignore lint/correctness/useExhaustiveDependencies: cursor read via ref.
  React.useEffect(() => {
    if (view !== "table") return;
    function onKey(e: KeyboardEvent) {
      // Chords (Ctrl/Cmd+J opens the assistant) belong to other handlers.
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (
        el &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          el.isContentEditable)
      ) {
        return;
      }
      if (pageRows.length === 0) return;
      if (e.key === "j") {
        e.preventDefault();
        setCursor((c) => Math.min((c < 0 ? -1 : c) + 1, pageRows.length - 1));
      } else if (e.key === "k") {
        e.preventDefault();
        setCursor((c) => Math.max((c < 0 ? pageRows.length : c) - 1, 0));
      } else if (e.key === "x") {
        // A cursor of -1 (nothing focused) indexes to undefined, which is the
        // same "do nothing" the explicit bounds check used to spell out.
        const row = pageRows[cursorRef.current];
        if (row) {
          e.preventDefault();
          toggleSelected(row.id);
        }
      } else if (e.key === "Enter") {
        const row = pageRows[cursorRef.current];
        if (row) {
          e.preventDefault();
          router.push(`/${projectKey}/issues/${row.number}`);
        }
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [view, pageRows, projectKey, router]);

  return (
    // `flex-1 min-h-0` so the list scrolls inside this panel instead of growing
    // the page — the toolbar and the pager stay put while the rows move.
    <div className="flex flex-1 min-h-0 flex-col gap-4">
      <div className="shrink-0 flex flex-col sm:flex-row sm:items-center gap-2">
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
          value={statusFilterValue(status)}
          onValueChange={(v) => setStatusFilter(v ?? ACTIVE_ITEM)}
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
          {view === "board" ? (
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
              variant={view === "table" ? "secondary" : "ghost"}
              size="sm"
              className="h-7 px-2"
              onClick={() => setView("table")}
              aria-label={t("viewTable")}
            >
              <List className="size-4" />
            </Button>
            <Button
              type="button"
              variant={view === "board" ? "secondary" : "ghost"}
              size="sm"
              className="h-7 px-2"
              onClick={() => setView("board")}
              aria-label={t("viewBoard")}
            >
              <LayoutGrid className="size-4" />
            </Button>
          </div>
          {canCreate ? (
            <Button onClick={() => setCreateOpen(true)}>
              <Plus className="size-4" />
              {t("new")}
            </Button>
          ) : null}
        </div>
      </div>

      {visible.length === 0 ? (
        <Empty className="shrink-0 flex-none border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CircleDot />
            </EmptyMedia>
            <EmptyTitle>{t("empty")}</EmptyTitle>
            <EmptyDescription>{t("emptyDescription")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : view === "board" ? (
        // The board has no bounded height of its own, so it gets the scroll
        // container here; columns grow and this wrapper scrolls.
        <div className="flex-1 min-h-0 overflow-y-auto">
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
              envName: i.environment
                ? stripProjectPrefix(i.environment.name, projectName)
                : null,
              assignee: i.assignee,
              labels: i.labels,
            }))}
            onStatusChange={onStatusChange}
            swimlane={swimlane}
          />
        </div>
      ) : (
        <div className="flex flex-1 min-h-0 flex-col gap-2">
          {selected.size > 0 ? (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2">
              <span className="text-sm font-medium">
                {t("selectedCount", { count: selected.size })}
              </span>
              <Select onValueChange={(v) => v && onBulkStatus(v as Status)}>
                <SelectTrigger className="h-8 w-40">
                  <SelectValue placeholder={t("bulkStatus")} />
                </SelectTrigger>
                <SelectContent>
                  {STATUSES.map((s) => (
                    <SelectItem key={s} value={s}>
                      {t(`status.${s}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <PersonPicker
                people={users}
                actionLabel={t("bulkAssignee")}
                noneLabel={t("unassigned")}
                onChange={onBulkAssignee}
              />
              <Button
                size="sm"
                variant="outline"
                className="text-destructive"
                onClick={onBulkDelete}
              >
                {tCommon("delete")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setSelected(new Set())}
              >
                {t("clearSelection")}
              </Button>
            </div>
          ) : null}
          <div
            className={cn(
              tableWrapperClass,
              "flex max-h-full min-h-0 flex-col"
            )}
          >
            {/* The table container is the scroll box (`flex-1 min-h-0`), so the
                `sticky` header pins to it while rows scroll underneath. */}
            {/* Fixed layout: the header widths hold and the title takes the
                rest. Pill cells use px-1 so the ghost pill's own padding
                lines its text up with the column header. */}
            <Table
              className="table-fixed min-w-2xl"
              containerClassName="flex-1 min-h-0"
            >
              <TableHeader className="sticky top-0 z-10 [&_th]:bg-card [&_th]:border-b">
                <TableRow>
                  <TableHead className="w-10">
                    <Checkbox
                      checked={
                        pageRows.length > 0 && selected.size === pageRows.length
                      }
                      onCheckedChange={toggleAll}
                      aria-label={t("selectAll")}
                    />
                  </TableHead>
                  <TableHead className="w-32">{t("columnKey")}</TableHead>
                  <TableHead>{t("columnTitle")}</TableHead>
                  <TableHead className="w-36">{t("columnStatus")}</TableHead>
                  <TableHead className="w-32">{t("columnPriority")}</TableHead>
                  <TableHead className="hidden w-28 xl:table-cell">
                    {t("columnEnvironment")}
                  </TableHead>
                  <TableHead className="w-36">{t("columnAssignee")}</TableHead>
                  <TableHead className="hidden w-28 xl:table-cell">
                    {t("columnCreated")}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {pageRows.map((issue, idx) => (
                  <TableRow
                    key={issue.id}
                    className={cursor === idx ? "bg-accent/60" : undefined}
                  >
                    <TableCell>
                      <Checkbox
                        checked={selected.has(issue.id)}
                        onCheckedChange={() => toggleSelected(issue.id)}
                        aria-label={t("selectRow")}
                      />
                    </TableCell>
                    <TableCell className="truncate font-mono text-sm text-muted-foreground">
                      <Link
                        href={`/${projectKey}/issues/${issue.number}`}
                        title={issueKey({
                          projectKey,
                          number: issue.number,
                          jiraKey: issue.jiraKey,
                        })}
                        className="hover:text-foreground hover:underline"
                      >
                        {issueKey({
                          projectKey,
                          number: issue.number,
                          jiraKey: issue.jiraKey,
                        })}
                      </Link>
                    </TableCell>
                    <TableCell className="overflow-hidden font-medium">
                      <span className="flex items-center gap-2">
                        <TypeIcon type={issue.type as IssueType} />
                        <Link
                          href={`/${projectKey}/issues/${issue.number}`}
                          title={issue.title}
                          className="truncate hover:underline"
                        >
                          {issue.title}
                        </Link>
                        <LabelChips
                          labels={issue.labels}
                          max={2}
                          className="inline-flex shrink-0 items-center gap-1"
                        />
                      </span>
                    </TableCell>
                    <TableCell className="px-1">
                      <StatusSelect
                        variant="cell"
                        value={issue.status as Status}
                        onChange={(s) => onStatusChange(issue.id, s)}
                      />
                    </TableCell>
                    <TableCell className="px-1">
                      <PrioritySelect
                        variant="cell"
                        value={issue.priority as Priority}
                        onChange={(p) => onPriorityChange(issue.id, p)}
                      />
                    </TableCell>
                    <TableCell className="hidden truncate text-sm text-muted-foreground xl:table-cell">
                      {issue.environment ? (
                        stripProjectPrefix(issue.environment.name, projectName)
                      ) : (
                        <span className="italic">{t("allEnvironments")}</span>
                      )}
                    </TableCell>
                    <TableCell className="px-1">
                      <AssigneeSelect
                        variant="cell"
                        users={users}
                        value={issue.assignee?.id ?? null}
                        onChange={(a) => onAssigneeChange(issue.id, a)}
                      />
                    </TableCell>
                    <TableCell className="hidden truncate text-xs text-muted-foreground xl:table-cell">
                      <RelativeTime date={issue.createdAt} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <TablePager
            pageIndex={currentPage}
            pageSize={pageSize}
            total={visible.length}
            onPageIndexChange={setPageIndex}
            onPageSizeChange={setPageSize}
          />
        </div>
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
  );
}
