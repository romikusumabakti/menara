import {
  draggable,
  dropTargetForElements,
  monitorForElements,
} from "@atlaskit/pragmatic-drag-and-drop/element/adapter";
import { autoScrollForElements } from "@atlaskit/pragmatic-drag-and-drop-auto-scroll/element";
import { Select as SelectPrimitive } from "@base-ui/react/select";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import {
  Bookmark,
  Bug,
  ChevronsLeftRight,
  ChevronsRightLeft,
  Ellipsis,
  type LucideIcon,
  SquareCheck,
  SquareStack,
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
import { PriorityIcon } from "@/components/priority-icon";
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
  ROW_LINK,
  RowContextMenu,
  RowContextMenuItems,
} from "@/components/ui/row-context-menu";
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
import { useLoadMore } from "@/hooks/use-load-more";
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
  epic: SquareStack,
};
const TYPE_COLOR: Record<IssueType, string> = {
  bug: "text-destructive",
  task: "text-blue-500",
  story: "text-emerald-500",
  epic: "text-violet-500",
};

export const PRIORITIES = ["low", "medium", "high", "urgent"] as const;
export type Priority = (typeof PRIORITIES)[number];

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
  /** The mirrored Jira status's name, shown as a badge unless it is the default. */
  jiraStatusName?: string | null;
  /**
   * The server's verdict: the Jira status is the project link's default for
   * the card's Menara status, so the column already says it. Absent counts
   * as not default.
   */
  jiraStatusIsDefault?: boolean;
  envName?: string | null;
  assignee?: UserRef | null;
  projectName?: string | null;
  labels?: LabelLite[];
};

export type Swimlane = "none" | "assignee";

export type SelectVariant = PickerVariant;

const TRIGGER_CLASS: Record<SelectVariant, string> = {
  default: "w-full",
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
          className={cn("w-full", className)}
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
  iconOnly = false,
}: {
  value: Priority;
  onChange: (v: Priority) => void;
  className?: string;
  variant?: SelectVariant;
  trigger?: PickerTrigger;
  /** Show only the icon in the trigger; the label stays its name and title. */
  iconOnly?: boolean;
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
          title={iconOnly ? t(`priority.${value}`) : undefined}
        >
          {/* SelectValue already renders the selected item's dot + label. */}
          {iconOnly ? (
            <SelectValue>
              <PriorityIcon priority={value} decorative />
            </SelectValue>
          ) : (
            <SelectValue />
          )}
        </SelectTrigger>
      )}
      <SelectContent alignItemWithTrigger={!trigger}>
        {PRIORITIES.map((p) => (
          <SelectItem key={p} value={p}>
            <span className="flex items-center gap-2">
              <PriorityIcon priority={p} decorative />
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
  firstNameOnly,
}: {
  users: AssignableUser[];
  value: string | null;
  onChange: (assigneeId: string | null) => void;
  className?: string;
  variant?: SelectVariant;
  trigger?: PickerTrigger;
  /** Trigger shows the avatar and first name only (full name as title). */
  firstNameOnly?: boolean;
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
      firstNameOnly={firstNameOnly}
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
  const moveTo = (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        {/* The status it has now; as wide as an icon. */}
        <span
          aria-hidden
          className={cn("mx-1 size-2 rounded-full", STATUS_DOT[issue.status])}
        />
        {t("board.moveTo")}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {moveTargets(issue.status).map((s) => (
          <DropdownMenuItem key={s} onClick={() => onMove(issue.id, s)}>
            <span className={cn("size-2 rounded-full", STATUS_DOT[s])} />
            {t(`status.${s}`)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
  return (
    <>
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
          <Ellipsis />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">{moveTo}</DropdownMenuContent>
      </DropdownMenu>
      <RowContextMenuItems>{moveTo}</RowContextMenuItems>
    </>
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
    <RowContextMenu
      render={
        <div
          ref={ref}
          data-board-card=""
          className={cn(
            "group flex shrink-0 cursor-grab flex-col gap-2 rounded-md border bg-card p-2.5 active:cursor-grabbing",
            dragging && "opacity-50"
          )}
        />
      }
    >
      <div className="flex items-center gap-2">
        {issue.type ? <TypeIcon type={issue.type} /> : null}
        {issue.priority ? <PriorityIcon priority={issue.priority} /> : null}
        {/* Links are draggable by default; off, a drag that starts on them
            moves the card instead of dragging the URL. */}
        <Link
          {...ROW_LINK}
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
      {issue.jiraStatusName && !issue.jiraStatusIsDefault ? (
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
    </RowContextMenu>
  );
}

/**
 * One status column of the board: the cards it has loaded so far (a page at
 * a time, most recent first) and how many issues of that status match the
 * filters on the server, loaded or not.
 */
export type BoardColumn = {
  issues: BoardIssue[];
  /** The status's total for the board's filters: the header count. */
  total: number;
  hasNextPage?: boolean;
  isFetchingNextPage?: boolean;
  /** No page has arrived yet. */
  isLoading?: boolean;
  /** The last page request failed; `fetchNextPage` retries it. */
  isError?: boolean;
  fetchNextPage?: () => void;
};

export type BoardColumns = Record<Status, BoardColumn>;

const NO_COLLAPSED: ReadonlySet<Status> = new Set();

// A column renders every loaded card up to this many, and only the ones in
// view past it: short columns stay plain (no measuring), and a full first page
// (50 cards) does not slow down opening the board.
const VIRTUALIZE_FROM = 20;
const CARD_ESTIMATE = 96;
const CARD_GAP = 8;
const LIST_PADDING = 8;

// The board's rows (the headers, the columns, each swimlane band) share one
// layout so their cells line up: a grid that wraps below @5xl/page, from
// @5xl/page a row where a collapsed column is a narrow strip and the others
// share the rest.
const BOARD_ROW = "grid grid-cols-1 gap-3 sm:grid-cols-2 @5xl/page:flex";
const cellClass = (collapsed: boolean) =>
  collapsed
    ? "@5xl/page:w-10 @5xl/page:flex-none"
    : "@5xl/page:min-w-0 @5xl/page:flex-1";

function StatusName({ status }: { status: Status }) {
  const t = useTranslations("issues");
  return (
    <>
      <span
        className={cn("size-2 shrink-0 rounded-full", STATUS_DOT[status])}
      />
      <span className="text-sm font-medium">{t(`status.${status}`)}</span>
    </>
  );
}

// A column's header: its status and the server's count, plus the button
// that folds it into a strip when the board lets columns collapse.
function ColumnHeader({
  status,
  total,
  onToggle,
}: {
  status: Status;
  total: number;
  onToggle?: (status: Status) => void;
}) {
  const t = useTranslations("issues");
  return (
    <div
      data-board-header={status}
      className="flex h-6 shrink-0 items-center gap-2 px-1"
    >
      <StatusName status={status} />
      <span className="text-xs text-muted-foreground tabular-nums">
        {total}
      </span>
      {onToggle ? (
        <Button
          variant="ghost"
          size="icon-xs"
          className="ms-auto text-muted-foreground"
          aria-expanded
          aria-label={t("board.collapse", { status: t(`status.${status}`) })}
          onClick={() => onToggle(status)}
        >
          <ChevronsRightLeft />
        </Button>
      ) : null}
    </div>
  );
}

// A collapsed column: a strip with its status and count that expands on click
// (from @5xl/page a narrow vertical strip, below a one-line row). Still a drop
// target, so a card can be moved there without opening it.
function CollapsedColumn({
  status,
  total,
  lane,
  onToggle,
}: {
  status: Status;
  total: number;
  lane: string;
  onToggle: (status: Status) => void;
}) {
  const t = useTranslations("issues");
  return (
    <ColumnDropZone
      status={status}
      lane={lane}
      className="rounded-lg border bg-muted/40 @5xl/page:h-full"
    >
      <div data-board-collapsed={status} data-board-header={status}>
        <button
          type="button"
          aria-expanded={false}
          // The accessible name carries the count the strip shows.
          aria-label={t("board.expand", {
            status: t(`status.${status}`),
            count: total,
          })}
          onClick={() => onToggle(status)}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 @5xl/page:flex-col @5xl/page:py-2"
        >
          <ChevronsLeftRight className="size-3.5 shrink-0 text-muted-foreground" />
          <span
            className={cn(
              "size-2 shrink-0 rounded-full @5xl/page:order-first",
              STATUS_DOT[status]
            )}
          />
          <span className="text-sm font-medium @5xl/page:[writing-mode:vertical-rl]">
            {t(`status.${status}`)}
          </span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {total}
          </span>
        </button>
      </div>
    </ColumnDropZone>
  );
}

// What sits under a column's loaded cards: the sentinel that asks for the
// next page as it scrolls into view (or a button where nothing scrolls the
// column on its own), the loading line, or a failed page's retry.
function ColumnMore({
  column,
  sentinel,
}: {
  column: BoardColumn;
  sentinel?: React.RefCallback<HTMLElement>;
}) {
  const t = useTranslations("issues");
  if (column.isError) {
    return (
      <div className="flex items-center justify-center gap-2 py-2 text-xs text-muted-foreground">
        <span>{t("board.loadFailed")}</span>
        <Button
          variant="outline"
          size="xs"
          onClick={() => column.fetchNextPage?.()}
        >
          {t("board.retry")}
        </Button>
      </div>
    );
  }
  if (column.isFetchingNextPage) {
    return (
      <p className="py-2 text-center text-xs text-muted-foreground">
        {t("board.loadingMore")}
      </p>
    );
  }
  if (!column.hasNextPage) return null;
  if (sentinel) return <div ref={sentinel} aria-hidden className="h-px" />;
  return (
    <Button
      variant="ghost"
      size="sm"
      className="w-full text-muted-foreground"
      onClick={() => column.fetchNextPage?.()}
    >
      {t("board.loadMore")}
    </Button>
  );
}

function ColumnEmpty({ loading }: { loading?: boolean }) {
  const t = useTranslations("issues");
  const tCommon = useTranslations("common");
  return (
    <p className="px-1 py-4 text-center text-xs text-muted-foreground">
      {loading ? tCommon("loading") : t("boardEmpty")}
    </p>
  );
}

// The cards of a long column, only the ones in view. The card being dragged
// stays mounted while the column scrolls under the drag (auto-scroll), so
// the drag keeps its source element.
function VirtualCards({
  issues,
  scroller,
  pinnedId,
  renderCard,
}: {
  issues: BoardIssue[];
  scroller: HTMLDivElement;
  pinnedId: string | null;
  renderCard: (issue: BoardIssue) => React.ReactNode;
}) {
  const pinned = pinnedId ? issues.findIndex((i) => i.id === pinnedId) : -1;
  const virtualizer = useVirtualizer({
    count: issues.length,
    getScrollElement: () => scroller,
    estimateSize: () => CARD_ESTIMATE,
    getItemKey: (index) => issues[index]?.id ?? index,
    gap: CARD_GAP,
    paddingStart: LIST_PADDING,
    paddingEnd: LIST_PADDING,
    overscan: 6,
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range);
      if (pinned < 0 || indexes.includes(pinned)) return indexes;
      return [...indexes, pinned].sort((a, b) => a - b);
    },
  });
  return (
    <div
      className="relative shrink-0"
      style={{ height: virtualizer.getTotalSize() }}
    >
      {virtualizer.getVirtualItems().map((item) => {
        const issue = issues[item.index];
        if (!issue) return null;
        return (
          <div
            key={item.key}
            data-index={item.index}
            ref={virtualizer.measureElement}
            className="absolute inset-x-2 top-0 flex flex-col"
            style={{ transform: `translateY(${item.start}px)` }}
          >
            {renderCard(issue)}
          </div>
        );
      })}
    </div>
  );
}

// A status column without swimlanes: its own scroll box (filling the board's
// height from @5xl/page, capped below) that loads the next page as its end
// scrolls into view, virtualized once it holds many cards.
function ScrollingColumn({
  status,
  column,
  pinnedId,
  renderCard,
}: {
  status: Status;
  column: BoardColumn;
  pinnedId: string | null;
  renderCard: (issue: BoardIssue, lane: string) => React.ReactNode;
}) {
  const [scroller, setScroller] = React.useState<HTMLDivElement | null>(null);
  const sentinel = useLoadMore({
    hasNextPage: column.hasNextPage ?? false,
    isFetching: column.isFetchingNextPage ?? false,
    isError: column.isError ?? false,
    onLoadMore: () => column.fetchNextPage?.(),
    root: scroller,
  });
  const card = (issue: BoardIssue) => renderCard(issue, "");
  let cards: React.ReactNode;
  if (column.issues.length === 0) {
    cards = column.isError ? null : <ColumnEmpty loading={column.isLoading} />;
  } else if (column.issues.length > VIRTUALIZE_FROM) {
    // The scroller's ref lands before paint; until then nothing renders, so a
    // long column never mounts every card once.
    cards = scroller && (
      <VirtualCards
        issues={column.issues}
        scroller={scroller}
        pinnedId={pinnedId}
        renderCard={card}
      />
    );
  } else {
    cards = (
      <div className="flex flex-col gap-2 p-2">{column.issues.map(card)}</div>
    );
  }
  return (
    <ColumnDropZone
      status={status}
      lane=""
      scroll
      onElement={setScroller}
      className="max-h-[70vh] overflow-y-auto @5xl/page:max-h-none @5xl/page:min-h-0 @5xl/page:flex-1"
    >
      {cards}
      <ColumnMore column={column} sentinel={sentinel} />
    </ColumnDropZone>
  );
}

// A status column's card list (or a collapsed strip's), highlighted while a
// card is dragged over it. With `scroll` it is also the column's scroll
// container, and a drag near its top or bottom edge scrolls it.
function ColumnDropZone({
  status,
  lane,
  scroll = false,
  onElement,
  className,
  children,
}: {
  status: Status;
  lane: string;
  scroll?: boolean;
  /** Receives the zone's element (the column's scroller with `scroll`). */
  onElement?: (element: HTMLDivElement | null) => void;
  className?: string;
  children: React.ReactNode;
}) {
  const [element, setElement] = React.useState<HTMLDivElement | null>(null);
  const [over, setOver] = React.useState(false);
  const ref = React.useCallback(
    (node: HTMLDivElement | null) => {
      setElement(node);
      onElement?.(node);
    },
    [onElement]
  );
  React.useEffect(() => {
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
    if (scroll) {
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
  }, [element, status, lane, scroll]);
  return (
    <div
      ref={ref}
      data-board-column={status}
      className={cn(
        "flex min-h-16 flex-col rounded-lg border border-dashed transition-colors",
        className,
        over && "border-primary/50 bg-muted/50"
      )}
    >
      {children}
    </div>
  );
}

/**
 * Moves a dropped card: one monitor per board, whatever the swimlanes.
 * Returns the id of the card being dragged (null between drags).
 */
function useCardDrops(
  onStatusChange: (id: string, status: Status) => void
): string | null {
  const onStatusChangeRef = React.useRef(onStatusChange);
  React.useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  });
  const [draggingId, setDraggingId] = React.useState<string | null>(null);
  React.useEffect(
    () =>
      monitorForElements({
        canMonitor: ({ source }) => isCardDrag(source.data),
        onDragStart: ({ source }) =>
          setDraggingId((source.data as CardDragData).id),
        onDrop: ({ source, location }) => {
          setDraggingId(null);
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
  return draggingId;
}

// Kanban-by-status board. Each column is one status: its header shows the
// server's count for the filters, its cards are the pages loaded so far.
// A card moves by dragging it to another status column (within its band with
// swimlanes; the band is not a drop target for the assignee) or via its own
// "Move to" menu. Columns in `collapsed` show as a strip with their count.
//
// Optional swimlanes split the loaded cards into horizontal bands by
// assignee, each a row of the status columns. The bands come from the cards
// loaded so far: a column loads its next page from the "Load more" button
// under the bands, and the new cards join their bands.
//
// The board owns its scrolling: callers give it a bounded flex column and
// it fills it. Without swimlanes each column scrolls on its own and loads
// its next page as its end comes into view; with them the bands scroll
// together in one outer scroll.
export function IssueBoard({
  columns,
  onStatusChange,
  showProject = false,
  swimlane = "none",
  collapsed = NO_COLLAPSED,
  onToggleCollapsed,
}: {
  columns: BoardColumns;
  onStatusChange: (id: string, status: Status) => void;
  showProject?: boolean;
  swimlane?: Swimlane;
  collapsed?: ReadonlySet<Status>;
  onToggleCollapsed?: (status: Status) => void;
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
  const draggingId = useCardDrops(move);
  const lanes = swimlane === "assignee";
  // The outer scroll (the whole board below @5xl/page, the bands with
  // swimlanes) scrolls too when a drag nears its edge. A ref callback, so it
  // follows the root element when the swimlane mode swaps it.
  const scrollRef = React.useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    return autoScrollForElements({
      element,
      canScroll: ({ source }) => isCardDrag(source.data),
    });
  }, []);
  const renderCard = (issue: BoardIssue, lane: string) => (
    <IssueCard
      key={issue.id}
      issue={issue}
      lane={lane}
      showProject={showProject}
      onStatusChange={move}
    />
  );
  const isCollapsed = (status: Status) =>
    onToggleCollapsed !== undefined && collapsed.has(status);

  const live = (
    <p role="status" aria-live="polite" data-board-live="" className="sr-only">
      {announcement}
    </p>
  );

  if (!lanes) {
    return (
      <div
        ref={scrollRef}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto @5xl/page:overflow-hidden"
      >
        {live}
        <div className={cn(BOARD_ROW, "@5xl/page:min-h-0 @5xl/page:flex-1")}>
          {STATUSES.map((status) =>
            isCollapsed(status) && onToggleCollapsed ? (
              <div key={status} className={cellClass(true)}>
                <CollapsedColumn
                  status={status}
                  total={columns[status].total}
                  lane=""
                  onToggle={onToggleCollapsed}
                />
              </div>
            ) : (
              <div
                key={status}
                className={cn(
                  "flex flex-col gap-2 @5xl/page:min-h-0",
                  cellClass(false)
                )}
              >
                <ColumnHeader
                  status={status}
                  total={columns[status].total}
                  onToggle={onToggleCollapsed}
                />
                <ScrollingColumn
                  status={status}
                  column={columns[status]}
                  pinnedId={draggingId}
                  renderCard={renderCard}
                />
              </div>
            )
          )}
        </div>
      </div>
    );
  }

  const noneLabel = t("unassigned");
  // Group the loaded cards, keeping the "none" bucket last and the rest
  // alphabetical.
  const groups = new Map<string, BoardIssue[]>();
  for (const status of STATUSES) {
    if (isCollapsed(status)) continue;
    for (const i of columns[status].issues) {
      const key = i.assignee?.name || noneLabel;
      const arr = groups.get(key);
      if (arr) arr.push(i);
      else groups.set(key, [i]);
    }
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
      <div className={BOARD_ROW}>
        {STATUSES.map((status) => (
          <div key={status} className={cellClass(isCollapsed(status))}>
            {isCollapsed(status) && onToggleCollapsed ? (
              <CollapsedColumn
                status={status}
                total={columns[status].total}
                lane=""
                onToggle={onToggleCollapsed}
              />
            ) : (
              <ColumnHeader
                status={status}
                total={columns[status].total}
                onToggle={onToggleCollapsed}
              />
            )}
          </div>
        ))}
      </div>
      {ordered.map((group) => {
        const cards = groups.get(group) ?? [];
        return (
          <div key={group} className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold">{group}</span>
              <span className="text-xs text-muted-foreground">
                {cards.length}
              </span>
            </div>
            <div className={BOARD_ROW}>
              {STATUSES.map((status) => {
                const column = cards.filter((i) => i.status === status);
                return (
                  <div key={status} className={cellClass(isCollapsed(status))}>
                    <ColumnDropZone
                      status={status}
                      lane={group}
                      className="h-full gap-2 p-2"
                    >
                      {isCollapsed(status) ? null : column.length === 0 ? (
                        <ColumnEmpty />
                      ) : (
                        column.map((issue) => renderCard(issue, group))
                      )}
                    </ColumnDropZone>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
      <div className={BOARD_ROW}>
        {STATUSES.map((status) => (
          <div key={status} className={cellClass(isCollapsed(status))}>
            {isCollapsed(status) ? null : (
              <ColumnMore column={columns[status]} />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
