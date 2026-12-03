import type { useTranslations } from "use-intl";
import {
  type AssignableUser,
  AssigneeSelect,
  type Priority,
  PrioritySelect,
  type Status,
  StatusSelect,
  TypeIcon,
} from "@/components/issues-board";
import { LabelChips } from "@/components/label-ui";
import { RelativeTime } from "@/components/relative-time";
import {
  type DataTableColumnDef,
  DataTableColumnHeader,
} from "@/components/ui/data-table";
import { Link } from "@/i18n/navigation";
import { issueKey } from "@/lib/issue-key";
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

/**
 * The columns of the issue tables (global and project): the same cells, pill
 * edits and widths. `showProject` adds the Project column the global list
 * needs and a single project's list does not.
 */
export function issueTableColumns({
  t,
  showProject,
  usersFor,
  onStatusChange,
  onPriorityChange,
  onAssigneeChange,
}: {
  t: ReturnType<typeof useTranslations<"issues">>;
  showProject: boolean;
  /** Who the assignee pill offers for this row. */
  usersFor: (issue: GlobalIssue) => AssignableUser[];
  onStatusChange: (id: string, status: Status) => void;
  onPriorityChange: (id: string, priority: Priority) => void;
  onAssigneeChange: (id: string, assigneeId: string | null) => void;
}): DataTableColumnDef<GlobalIssue>[] {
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
    meta: {
      headClassName: "hidden w-28 2xl:table-cell",
      cellClassName: "hidden truncate 2xl:table-cell",
      label: t("columnProject"),
    },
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
      // table's min width holds it.
      meta: {
        headClassName: "min-w-80",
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
          users={usersFor(row.original)}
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
  ];
}
