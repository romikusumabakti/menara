import {
  draggable,
  dropTargetForElements,
  monitorForElements,
} from "@atlaskit/pragmatic-drag-and-drop/element/adapter";
import { autoScrollForElements } from "@atlaskit/pragmatic-drag-and-drop-auto-scroll/element";
import { Select as SelectPrimitive } from "@base-ui/react/select";
import {
  Bookmark,
  Bug,
  Layers,
  type LucideIcon,
  MoreHorizontal,
  SquareCheck,
} from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import {
  CELL_TRIGGER,
  COMPACT_TRIGGER,
  type PickerTrigger,
  type PickerVariant,
} from "@/components/compact-trigger";
import { LabelChips } from "@/components/label-ui";
import { PersonPicker } from "@/components/person-picker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { UserName } from "@/components/user/user-name";
import { Link } from "@/i18n/navigation";
import type { JiraStatusMapEntry, LabelLite } from "@/lib/db/schema";
import { issueKey } from "@/lib/issue-key";
import type { UserRef } from "@/lib/types";
import { cn } from "@/lib/utils";

export const STATUSES = ["open", "in_progress", "resolved", "closed"] as const;
export type Status = (typeof STATUSES)[number];

export const STATUS_DOT: Record<Status, string> = {
  open: "bg-amber-500",
  in_progress: "bg-blue-500",
  resolved: "bg-success",
  closed: "bg-muted-foreground",
};

export const ISSUE_TYPES = ["bug", "task", "story", "epic"] as const;
export type IssueType = (typeof ISSUE_TYPES)[number];

const TYPE_ICON: Record<IssueType, LucideIcon> = {
  bug: Bug,
  task: SquareCheck,
  story: Bookmark,
  epic: Layers,
};
const TYPE_COLOR: Record<IssueType, string> = {
  bug: "text-destructive",
  task: "text-blue-500",
  story: "text-emerald-500",
  epic: "text-violet-500",
};

export const PRIORITIES = ["low", "medium", "high", "urgent"] as const;
export type Priority = (typeof PRIORITIES)[number];

// Ascending urgency: muted → blue → amber → red.
export const PRIORITY_DOT: Record<Priority, string> = {
  low: "bg-muted-foreground",
  medium: "bg-blue-500",
  high: "bg-amber-500",
  urgent: "bg-destructive",
};

// A minimal shape both the project-scoped and global issue lists can produce.
export type BoardIssue = {
  id: string;
  number: number;
  title: string;
  status: Status;
  type?: IssueType;
  priority?: Priority;
  keyPrefix: string;
  /** The mirrored Jira key, shown instead of `keyPrefix-number`. */
  jiraKey?: string | null;
  /** The mirrored Jira status's name, shown as a badge when it adds to the column. */
  jiraStatusName?: string | null;
  envName?: string | null;
  assignee?: UserRef | null;
  projectName?: string | null;
  labels?: LabelLite[];
};

export type Swimlane = "none" | "assignee";

export type SelectVariant = PickerVariant;

const TRIGGER_CLASS: Record<SelectVariant, string> = {
  default: "h-8 w-full",
  compact: COMPACT_TRIGGER,
  cell: CELL_TRIGGER,
};

function triggerClass(variant: SelectVariant, className?: string) {
  return cn(TRIGGER_CLASS[variant], className);
}

// A caller-drawn trigger (issue property chips/rows): no chevron, no
// SelectValue — the caller's content already shows the value.
function CustomSelectTrigger({ trigger }: { trigger: PickerTrigger }) {
  return (
    <SelectPrimitive.Trigger render={trigger.render}>
      {trigger.content}
    </SelectPrimitive.Trigger>
  );
}

// Status control with a colored dot, reused by the table and board.
// Pass variant="compact" for dense rows and cards.
export function StatusSelect({
  value,
  onChange,
  className,
  variant = "default",
  trigger,
}: {
  value: Status;
  onChange: (s: Status) => void;
  className?: string;
  variant?: SelectVariant;
  trigger?: PickerTrigger;
}) {
  const t = useTranslations("issues");
  return (
    <Select value={value} onValueChange={(v) => v && onChange(v as Status)}>
      {trigger ? (
        <CustomSelectTrigger trigger={trigger} />
      ) : (
        <SelectTrigger
          className={triggerClass(variant, className)}
          aria-label={t(`status.${value}`)}
        >
          {/* No dot here: SelectValue renders the selected item's own content
              (dot + label) via Base UI's ItemText, so adding one would double it. */}
          <SelectValue />
        </SelectTrigger>
      )}
      <SelectContent alignItemWithTrigger={!trigger}>
        {STATUSES.map((s) => (
          <SelectItem key={s} value={s}>
            <span className="flex items-center gap-2">
              <span className={cn("size-2 rounded-full", STATUS_DOT[s])} />
              {t(`status.${s}`)}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

// Picks among a link's Jira statuses (its status map), grouped under the four
// Menara statuses they map to. Sends the Jira status id; the server sets the
// mapped Menara status with it. Drawn only through a caller's trigger.
export function JiraStatusSelect({
  value,
  statusMap,
  onChange,
  trigger,
}: {
  value: string | null;
  statusMap: JiraStatusMapEntry[];
  onChange: (jiraStatusId: string) => void;
  trigger: PickerTrigger;
}) {
  const t = useTranslations("issues");
  return (
    <Select value={value} onValueChange={(v) => v && onChange(v)}>
      <CustomSelectTrigger trigger={trigger} />
      <SelectContent alignItemWithTrigger={false}>
        {STATUSES.map((s) => {
          const entries = statusMap.filter((e) => e.status === s);
          if (entries.length === 0) return null;
          return (
            <SelectGroup key={s}>
              <SelectLabel>{t(`status.${s}`)}</SelectLabel>
              {entries.map((e) => (
                <SelectItem key={e.id} value={e.id}>
                  <span className="flex items-center gap-2">
                    <span
                      className={cn("size-2 rounded-full", STATUS_DOT[s])}
                    />
                    {e.name}
                  </span>
                </SelectItem>
              ))}
            </SelectGroup>
          );
        })}
      </SelectContent>
    </Select>
  );
}

// Colored type glyph for compact rows (list key cell, board card).
export function TypeIcon({
  type,
  className,
}: {
  type: IssueType;
  className?: string;
}) {
  const t = useTranslations("issues");
  const Icon = TYPE_ICON[type];
  return (
    <Icon
      className={cn("size-4 shrink-0", TYPE_COLOR[type], className)}
      aria-label={t(`type.${type}`)}
    />
  );
}

// Type control, reused by the create dialog and inline cells.
export function TypeSelect({
  value,
  onChange,
  className,
  trigger,
}: {
  value: IssueType;
  onChange: (v: IssueType) => void;
  className?: string;
  trigger?: PickerTrigger;
}) {
  const t = useTranslations("issues");
  return (
    <Select value={value} onValueChange={(v) => v && onChange(v as IssueType)}>
      {trigger ? (
        <CustomSelectTrigger trigger={trigger} />
      ) : (
        <SelectTrigger
          className={cn("h-8 w-full", className)}
          aria-label={t(`type.${value}`)}
        >
          {/* SelectValue already renders the selected item's icon + label. */}
          <SelectValue />
        </SelectTrigger>
      )}
      <SelectContent alignItemWithTrigger={!trigger}>
        {ISSUE_TYPES.map((ty) => (
          <SelectItem key={ty} value={ty}>
            <span className="flex items-center gap-2">
              <TypeIcon type={ty} />
              {t(`type.${ty}`)}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

// Priority control with an urgency dot, reused by the table, board, and dialog.
// Pass variant="compact" for dense rows and cards.
export function PrioritySelect({
  value,
  onChange,
  className,
  variant = "default",
  trigger,
}: {
  value: Priority;
  onChange: (v: Priority) => void;
  className?: string;
  variant?: SelectVariant;
  trigger?: PickerTrigger;
}) {
  const t = useTranslations("issues");
  return (
    <Select value={value} onValueChange={(v) => v && onChange(v as Priority)}>
      {trigger ? (
        <CustomSelectTrigger trigger={trigger} />
      ) : (
        <SelectTrigger
          className={triggerClass(variant, className)}
          aria-label={t(`priority.${value}`)}
        >
          {/* SelectValue already renders the selected item's dot + label. */}
          <SelectValue />
        </SelectTrigger>
      )}
      <SelectContent alignItemWithTrigger={!trigger}>
        {PRIORITIES.map((p) => (
          <SelectItem key={p} value={p}>
            <span className="flex items-center gap-2">
              <span className={cn("size-2 rounded-full", PRIORITY_DOT[p])} />
              {t(`priority.${p}`)}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export type AssignableUser = UserRef & {
  email?: string | null;
  status?: { emoji: string | null; text: string | null } | null;
};

// Assignee picker reused by the create dialog and the inline table/board cells.
// `null` = unassigned. Pass variant="compact" for dense rows and cards.
export function AssigneeSelect({
  users,
  value,
  onChange,
  className,
  variant = "default",
  trigger,
}: {
  users: AssignableUser[];
  value: string | null;
  onChange: (assigneeId: string | null) => void;
  className?: string;
  variant?: SelectVariant;
  trigger?: PickerTrigger;
}) {
  const t = useTranslations("issues");
  return (
    <PersonPicker
      people={users}
      value={value}
      onChange={onChange}
      noneLabel={t("unassigned")}
      aria-label={t("assignee")}
      variant={variant}
      className={className}
      trigger={trigger}
    />
  );
}

/**
 * The status a card dropped on `target` moves to: null when it was dropped
 * outside every column or back on its own.
 */
export function dropStatus(
  from: Status,
  target: Status | undefined
): Status | null {
  return target && target !== from ? target : null;
}

// `lane` is the swimlane band ("" without swimlanes): a card moves between
// the status columns of its own band only, so a drop never looks like a
// reassignment it is not.
type CardDragData = {
  type: "issue-card";
  id: string;
  status: Status;
  lane: string;
};

function isCardDrag(data: Record<string | symbol, unknown>): boolean {
  return data.type === "issue-card";
}

/** Whether a column (in band `column.lane`) takes the dragged `source`. */
export function acceptsCard(
  source: Record<string | symbol, unknown>,
  column: { lane: string }
): boolean {
  return isCardDrag(source) && source.lane === column.lane;
}

/**
 * The statuses a card in `from` can move to from its menu: the ones a column
 * drop would take (every column of its own band but its own).
 */
export function moveTargets(from: Status): Status[] {
  return STATUSES.filter((s) => dropStatus(from, s) !== null);
}

// The card's "⋯" menu: "Move to → status", the keyboard, touch and
// screen-reader way to do what a drag does. Shown on hover and focus, and
// always on touch screens, which have no hover.
function IssueCardMenu({
  issue,
  label,
  onMove,
}: {
  issue: BoardIssue;
  label: string;
  onMove: (id: string, status: Status) => void;
}) {
  const t = useTranslations("issues");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className="ml-auto shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100"
            aria-label={t("board.cardMenu", { key: label })}
          />
        }
      >
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{t("board.moveTo")}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {moveTargets(issue.status).map((s) => (
              <DropdownMenuItem key={s} onClick={() => onMove(issue.id, s)}>
                <span className={cn("size-2 rounded-full", STATUS_DOT[s])} />
                {t(`status.${s}`)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// Kanban-by-status board. Columns are the fixed status set; a card moves by
// dragging it to another column, or by its own "⋯ → Move to" menu (the
// keyboard and screen-reader way).
function IssueCard({
  issue,
  lane,
  showProject,
  onStatusChange,
}: {
  issue: BoardIssue;
  lane: string;
  showProject: boolean;
  onStatusChange: (id: string, status: Status) => void;
}) {
  const t = useTranslations("issues");
  const ref = React.useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = React.useState(false);
  const key = issueKey({
    projectKey: issue.keyPrefix,
    number: issue.number,
    jiraKey: issue.jiraKey,
  });
  React.useEffect(() => {
    const element = ref.current;
    if (!element) return;
    return draggable({
      element,
      getInitialData: (): CardDragData => ({
        type: "issue-card",
        id: issue.id,
        status: issue.status,
        lane,
      }),
      onDragStart: () => setDragging(true),
      onDrop: () => setDragging(false),
    });
  }, [issue.id, issue.status, lane]);

  return (
    <div
      ref={ref}
      data-board-card=""
      className={cn(
        "group flex shrink-0 cursor-grab flex-col gap-2 rounded-md border bg-card p-2.5 active:cursor-grabbing",
        dragging && "opacity-50"
      )}
    >
      <div className="flex items-center gap-2">
        {issue.type ? <TypeIcon type={issue.type} /> : null}
        {issue.priority ? (
          <span
            className={cn("size-2 rounded-full", PRIORITY_DOT[issue.priority])}
          />
        ) : null}
        {/* Links are draggable by default; off, a drag that starts on them
            moves the card instead of dragging the URL. */}
        <Link
          href={`/${issue.keyPrefix}/issues/${issue.number}`}
          draggable={false}
          className="font-mono text-sm text-muted-foreground hover:text-foreground hover:underline"
        >
          {key}
        </Link>
        {showProject && issue.projectName ? (
          <span className="truncate text-[11px] text-muted-foreground">
            · {issue.projectName}
          </span>
        ) : null}
        <IssueCardMenu issue={issue} label={key} onMove={onStatusChange} />
      </div>
      <Link
        href={`/${issue.keyPrefix}/issues/${issue.number}`}
        draggable={false}
        className="text-sm font-medium leading-snug hover:underline"
      >
        {issue.title}
      </Link>
      {issue.labels && issue.labels.length > 0 ? (
        <LabelChips labels={issue.labels} max={3} />
      ) : null}
      {issue.jiraStatusName &&
      issue.jiraStatusName !== t(`status.${issue.status}`) ? (
        <Badge
          data-slot="jira-status"
          variant="outline"
          className="max-w-full self-start truncate font-normal"
        >
          {issue.jiraStatusName}
        </Badge>
      ) : null}
      {issue.envName || issue.assignee ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          {issue.envName ? <span>{issue.envName}</span> : null}
          {issue.envName && issue.assignee ? (
            <span aria-hidden="true">·</span>
          ) : null}
          {issue.assignee ? <UserName user={issue.assignee} avatar /> : null}
        </div>
      ) : null}
    </div>
  );
}

// The status-column kanban for one set of issues. Reused per swimlane band.
// With `fill` (no swimlanes) the four columns fill the board's height from xl
// up, each scrolling its own cards under a header that stays put; narrower,
// the columns wrap into rows and the board scrolls as one.
function StatusColumns({
  issues,
  lane = "",
  fill = false,
  showProject,
  onStatusChange,
}: {
  issues: BoardIssue[];
  lane?: string;
  fill?: boolean;
  showProject: boolean;
  onStatusChange: (id: string, status: Status) => void;
}) {
  const t = useTranslations("issues");
  return (
    <div
      className={cn(
        "grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4",
        fill && "xl:min-h-0 xl:flex-1 xl:grid-rows-[minmax(0,1fr)]"
      )}
    >
      {STATUSES.map((status) => {
        const column = issues.filter((i) => i.status === status);
        return (
          <div
            key={status}
            className={cn("flex flex-col gap-2", fill && "xl:min-h-0")}
          >
            <div className="flex shrink-0 items-center gap-2 px-1">
              <span className={cn("size-2 rounded-full", STATUS_DOT[status])} />
              <span className="text-sm font-medium">
                {t(`status.${status}`)}
              </span>
              <span className="text-xs text-muted-foreground">
                {column.length}
              </span>
            </div>
            <ColumnDropZone status={status} lane={lane} fill={fill}>
              {column.length === 0 ? (
                <p className="px-1 py-4 text-center text-xs text-muted-foreground">
                  {t("boardEmpty")}
                </p>
              ) : (
                column.map((issue) => (
                  <IssueCard
                    key={issue.id}
                    issue={issue}
                    lane={lane}
                    showProject={showProject}
                    onStatusChange={onStatusChange}
                  />
                ))
              )}
            </ColumnDropZone>
          </div>
        );
      })}
    </div>
  );
}

// A status column's card list, highlighted while a card is dragged over it.
// With `fill` it is also the column's scroll container, and a drag near its
// top or bottom edge scrolls it.
function ColumnDropZone({
  status,
  lane,
  fill,
  children,
}: {
  status: Status;
  lane: string;
  fill: boolean;
  children: React.ReactNode;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [over, setOver] = React.useState(false);
  React.useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const canTake = (data: Record<string | symbol, unknown>) =>
      acceptsCard(data, { lane });
    const cleanups = [
      dropTargetForElements({
        element,
        getData: () => ({ status }),
        canDrop: ({ source }) => canTake(source.data),
        onDragEnter: () => setOver(true),
        onDragLeave: () => setOver(false),
        onDrop: () => setOver(false),
      }),
    ];
    if (fill) {
      cleanups.push(
        autoScrollForElements({
          element,
          canScroll: ({ source }) => canTake(source.data),
        })
      );
    }
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [status, lane, fill]);
  return (
    <div
      ref={ref}
      data-board-column={status}
      className={cn(
        "flex min-h-16 flex-col gap-2 rounded-lg border border-dashed p-2 transition-colors",
        fill && "xl:min-h-0 xl:flex-1 xl:overflow-y-auto",
        over && "border-primary/50 bg-muted/50"
      )}
    >
      {children}
    </div>
  );
}

/** Moves a dropped card: one monitor per board, whatever the swimlanes. */
function useCardDrops(onStatusChange: (id: string, status: Status) => void) {
  const onStatusChangeRef = React.useRef(onStatusChange);
  React.useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  });
  React.useEffect(
    () =>
      monitorForElements({
        canMonitor: ({ source }) => isCardDrag(source.data),
        onDrop: ({ source, location }) => {
          const card = source.data as CardDragData;
          const target = location.current.dropTargets[0]?.data.status as
            | Status
            | undefined;
          const next = dropStatus(card.status, target);
          if (next) onStatusChangeRef.current(card.id, next);
        },
      }),
    []
  );
}

// Kanban-by-status board. Optional swimlanes split the issues into horizontal
// bands by assignee, each an independent status kanban; a card moves by
// dragging it to another status column (within its band; the band is not a
// drop target for the assignee) or via its own "Move to" menu.
//
// The board owns its scrolling: callers give it a bounded flex column and
// it fills it. Without swimlanes each column scrolls on its own (from xl up);
// with them the bands scroll together in one outer scroll.
export function IssueBoard({
  issues,
  onStatusChange,
  showProject = false,
  swimlane = "none",
}: {
  issues: BoardIssue[];
  onStatusChange: (id: string, status: Status) => void;
  showProject?: boolean;
  swimlane?: Swimlane;
}) {
  const t = useTranslations("issues");
  const [announcement, setAnnouncement] = React.useState("");
  // One way to move a card, whether it was dropped or picked from its menu;
  // the live region tells screen readers where it went.
  const move = React.useCallback(
    (id: string, status: Status) => {
      onStatusChange(id, status);
      setAnnouncement(t("board.moved", { status: t(`status.${status}`) }));
    },
    [onStatusChange, t]
  );
  useCardDrops(move);
  const lanes = swimlane === "assignee";
  // The outer scroll (the whole board below xl, the bands with swimlanes)
  // scrolls too when a drag nears its edge. A ref callback, so it follows
  // the root element when the swimlane mode swaps it.
  const scrollRef = React.useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    return autoScrollForElements({
      element,
      canScroll: ({ source }) => isCardDrag(source.data),
    });
  }, []);

  const live = (
    <p role="status" aria-live="polite" data-board-live="" className="sr-only">
      {announcement}
    </p>
  );

  if (!lanes) {
    return (
      <div
        ref={scrollRef}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto xl:overflow-hidden"
      >
        {live}
        <StatusColumns
          issues={issues}
          fill
          showProject={showProject}
          onStatusChange={move}
        />
      </div>
    );
  }

  const noneLabel = t("unassigned");
  // Group, keeping the "none" bucket last and the rest alphabetical.
  const groups = new Map<string, BoardIssue[]>();
  for (const i of issues) {
    const key = i.assignee?.name || noneLabel;
    const arr = groups.get(key);
    if (arr) arr.push(i);
    else groups.set(key, [i]);
  }
  const ordered = [...groups.keys()].sort((a, b) => {
    if (a === noneLabel) return 1;
    if (b === noneLabel) return -1;
    return a.localeCompare(b);
  });

  return (
    <div
      ref={scrollRef}
      className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto"
    >
      {live}
      {ordered.map((group) => (
        <div key={group} className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold">{group}</span>
            <span className="text-xs text-muted-foreground">
              {groups.get(group)?.length ?? 0}
            </span>
          </div>
          <StatusColumns
            issues={groups.get(group) ?? []}
            lane={group}
            showProject={showProject}
            onStatusChange={move}
          />
        </div>
      ))}
    </div>
  );
}
