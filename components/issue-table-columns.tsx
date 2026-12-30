import { ChevronDownIcon } from "lucide-react";
import type { useTranslations } from "use-intl";
import { CELL_TRIGGER } from "@/components/compact-trigger";
import {
  type AssignableUser,
  AssigneeSelect,
  JiraStatusSelect,
  type Priority,
  PrioritySelect,
  STATUS_DOT,
  type Status,
  StatusSelect,
  TypeIcon,
} from "@/components/issues-board";
import { LabelChips } from "@/components/label-ui";
import { PriorityIcon } from "@/components/priority-icon";
import { RelativeTime } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import {
  type DataTableColumnDef,
  DataTableColumnHeader,
} from "@/components/ui/data-table";
import { ROW_LINK } from "@/components/ui/row-context-menu";
import { Link } from "@/i18n/navigation";
import type { JiraStatusMapEntry } from "@/lib/db/schema";
import { issueKey } from "@/lib/issue-key";
import { cn } from "@/lib/utils";
import type { GlobalIssue } from "@/web/api/issues";

/** The key a person sees: the Jira key of a mirrored issue, else our own. */
export const shownKey = (issue: GlobalIssue) =>
  issueKey({
    projectKey: issue.project.key,
    number: issue.number,
    jiraKey: issue.jiraKey,
  });

/** Issue detail lives under the project key, not under the list. */
export const issueHref = (issue: GlobalIssue) =>
  `/${issue.project.key}/issues/${issue.number}`;

/** The Menara status dot and a Jira status name, as the cell shows them. */
function JiraStatusContent({ issue }: { issue: GlobalIssue }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span
        className={cn("size-2 shrink-0 rounded-full", STATUS_DOT[issue.status])}
      />
      <span className="truncate">{issue.jiraStatusName}</span>
    </span>
  );
}

/**
 * The status cell. A synced issue whose project link has a status map shows
 * its Jira status, as the issue page does, and picks among the link's Jira
 * statuses by id. One whose Jira status the map does not list (added in Jira
 * since the map was last refreshed) shows it read-only, since the picker
 * cannot mark it as the current value; the issue page still edits it. Every
 * other row picks a Menara status.
 */
function StatusCell({
  issue,
  statusMap,
  onStatusChange,
  onJiraStatusChange,
}: {
  issue: GlobalIssue;
  statusMap: JiraStatusMapEntry[] | undefined;
  onStatusChange: (id: string, status: Status) => void;
  onJiraStatusChange?: (
    id: string,
    jiraStatusId: string,
    projectId: string
  ) => void;
}) {
  if (!statusMap?.length || !issue.jiraStatusName || !onJiraStatusChange) {
    return (
      <StatusSelect
        variant="cell"
        value={issue.status}
        onChange={(s) => onStatusChange(issue.id, s)}
      />
    );
  }
  if (!statusMap.some((e) => e.id === issue.jiraStatusId)) {
    return (
      <span
        data-slot="jira-status"
        title={issue.jiraStatusName}
        className="flex h-7 min-w-0 items-center px-2 text-sm"
      >
        <JiraStatusContent issue={issue} />
      </span>
    );
  }
  return (
    <JiraStatusSelect
      value={issue.jiraStatusId}
      statusMap={statusMap}
      onChange={(jiraStatusId) =>
        onJiraStatusChange(issue.id, jiraStatusId, issue.projectId)
      }
      trigger={{
        render: (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn(CELL_TRIGGER, "text-sm")}
            title={issue.jiraStatusName}
          />
        ),
        content: (
          <>
            <JiraStatusContent issue={issue} />
            <ChevronDownIcon className="pointer-events-none size-4 text-muted-foreground" />
          </>
        ),
      }}
    />
  );
}

/**
 * The secondary columns (project, environment, dates) share one width; the
 * `showFrom` breakpoint, passed as `secondaryFrom`, decides where they join.
 */
const SECONDARY_WIDTH = { headClassName: "w-28", cellClassName: "truncate" };

/**
 * The columns of the issue tables (global and project): the same cells, pill
 * edits and widths. The global list adds Project; a project's list adds
 * Environment instead and, with fewer columns, shows the secondary ones from
 * `xl` rather than `2xl`.
 */
export function issueTableColumns({
  t,
  showProject = false,
  showEnvironment = false,
  secondaryFrom = "2xl",
  usersFor,
  onStatusChange,
  onPriorityChange,
  onAssigneeChange,
  jiraStatusMaps,
  onJiraStatusChange,
}: {
  t: ReturnType<typeof useTranslations<"issues">>;
  showProject?: boolean;
  showEnvironment?: boolean;
  /** The breakpoint from which the secondary columns show. */
  secondaryFrom?: "xl" | "2xl";
  /** Who the assignee pill offers for this row. */
  usersFor: (issue: GlobalIssue) => AssignableUser[];
  onStatusChange: (id: string, status: Status) => void;
  onPriorityChange: (id: string, priority: Priority) => void;
  onAssigneeChange: (id: string, assigneeId: string | null) => void;
  /** projectId → its Jira link's status map (only links that push). */
  jiraStatusMaps?: Record<string, JiraStatusMapEntry[]>;
  /** A Jira status picked for a synced row, by its Jira status id. */
  onJiraStatusChange?: (
    id: string,
    jiraStatusId: string,
    projectId: string
  ) => void;
}): DataTableColumnDef<GlobalIssue>[] {
  const secondary = { ...SECONDARY_WIDTH, showFrom: secondaryFrom };
  const environment: DataTableColumnDef<GlobalIssue> = {
    id: "environment",
    accessorFn: (i) => i.environment?.name ?? "",
    enableSorting: false,
    header: t("columnEnvironment"),
    cell: ({ row }) => (
      <span className="text-sm text-muted-foreground">
        {row.original.environment ? (
          row.original.environment.name
        ) : (
          <span className="italic">{t("allEnvironments")}</span>
        )}
      </span>
    ),
    meta: { ...secondary, label: t("columnEnvironment") },
  };
  const project: DataTableColumnDef<GlobalIssue> = {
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
    meta: { ...secondary, label: t("columnProject") },
  };
  return [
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
          {...ROW_LINK}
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
      // No width of its own: the title takes what the fixed columns leave
      // (the table's min width is its floor under table-fixed).
      meta: {
        cellClassName: "overflow-hidden",
        label: t("columnTitle"),
      },
    },
    ...(showProject ? [project] : []),
    {
      id: "status",
      accessorKey: "status",
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title={t("columnStatus")} />
      ),
      cell: ({ row }) => (
        <StatusCell
          issue={row.original}
          statusMap={jiraStatusMaps?.[row.original.projectId]}
          onStatusChange={onStatusChange}
          onJiraStatusChange={onJiraStatusChange}
        />
      ),
      meta: {
        headClassName: "w-36",
        cellClassName: "px-1",
        label: t("columnStatus"),
      },
    },
    {
      id: "priority",
      accessorKey: "priority",
      header: ({ column }) => (
        <DataTableColumnHeader
          column={column}
          title={t("columnPriority")}
          icon={<PriorityIcon priority="high" decorative />}
        />
      ),
      cell: ({ row }) => (
        <PrioritySelect
          variant="cell"
          iconOnly
          value={row.original.priority}
          onChange={(p) => onPriorityChange(row.original.id, p)}
        />
      ),
      // Icon only (named by aria-label and title): fits the icon and the hover
      // chevron.
      meta: {
        headClassName: "w-20",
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
          firstNameOnly
          users={usersFor(row.original)}
          value={row.original.assignee?.id ?? null}
          onChange={(a) => onAssigneeChange(row.original.id, a)}
        />
      ),
      // "Unassigned" fits in w-32. Below @7xl/page the extra room goes to the
      // title (50+ title characters at 1280 with the sidebar open); from
      // @7xl/page names get w-40.
      meta: {
        headClassName: "w-32 @7xl/page:w-40",
        cellClassName: "px-1",
        label: t("columnAssignee"),
      },
    },
    ...(showEnvironment ? [environment] : []),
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
      meta: { ...secondary, label: t("columnCreated") },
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
      meta: { ...secondary, label: t("columnUpdated") },
    },
  ];
}
