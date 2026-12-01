import { AtSign, Bell, CircleAlert, CircleDot } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { TooltipHint } from "@/components/ui/tooltip";
import { Link } from "@/i18n/navigation";
import type { Notification } from "@/web/api/notifications";
import {
  markAllNotificationsRead,
  markNotificationRead,
} from "@/web/api/notifications";

type NotificationGroup = {
  head: Notification;
  ids: string[];
  count: number;
};

/**
 * Collapse runs of consecutive unread notifications with the same type and
 * link (a deploy failing again and again) into one item, as the Home
 * attention strip does. Read items always stand alone.
 */
export function groupNotifications(items: Notification[]): NotificationGroup[] {
  const groups: NotificationGroup[] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (
      last &&
      !item.readAt &&
      !last.head.readAt &&
      last.head.type === item.type &&
      last.head.href === item.href
    ) {
      last.ids.push(item.id);
      last.count += 1;
    } else {
      groups.push({ head: item, ids: [item.id], count: 1 });
    }
  }
  return groups;
}

type MessageKey =
  | "issue_assigned"
  | "run_failed"
  | "issue_mention"
  | "jira_push_failed";

export function NotificationBell({
  initialNotifications,
  initialUnread,
}: {
  initialNotifications: Notification[];
  initialUnread: number;
}) {
  const t = useTranslations("notifications");

  const [items, setItems] = React.useState(initialNotifications);
  const [unread, setUnread] = React.useState(initialUnread);
  const [open, setOpen] = React.useState(false);

  // Re-sync when the queries refetch (after a mutation, or on focus).
  React.useEffect(() => setItems(initialNotifications), [initialNotifications]);
  React.useEffect(() => setUnread(initialUnread), [initialUnread]);

  // The link navigates on its own (so middle-click and new tab work); the
  // click only marks the group read and closes the popover.
  function onItemClick(group: NotificationGroup) {
    setOpen(false);
    if (group.head.readAt) return;
    const now = new Date().toISOString();
    const ids = new Set(group.ids);
    setItems((prev) =>
      prev.map((i) => (ids.has(i.id) ? { ...i, readAt: now } : i))
    );
    setUnread((u) => Math.max(0, u - ids.size));
    for (const id of group.ids) void markNotificationRead(id);
  }

  async function onMarkAll() {
    setItems((prev) =>
      prev.map((i) => ({ ...i, readAt: i.readAt ?? new Date().toISOString() }))
    );
    setUnread(0);
    await markAllNotificationsRead();
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <TooltipHint label={t("ariaLabel")}>
        <PopoverTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              className="relative size-8"
              aria-label={t("ariaLabel")}
            />
          }
        >
          <Bell className="size-4" />
          {unread > 0 ? (
            <span className="absolute -top-0.5 -end-0.5 flex min-w-4 h-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold text-primary-foreground">
              {unread > 9 ? "9+" : unread}
            </span>
          ) : null}
        </PopoverTrigger>
      </TooltipHint>
      <PopoverContent align="end" className="w-96 gap-0 p-0">
        <div className="flex items-center justify-between px-3 py-2.5 border-b">
          <span className="text-sm font-medium">{t("title")}</span>
          {unread > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-xs hover:bg-muted dark:hover:bg-muted"
              onClick={onMarkAll}
            >
              {t("markAllRead")}
            </Button>
          ) : null}
        </div>
        {items.length === 0 ? (
          <p className="px-3 py-8 text-center text-sm text-muted-foreground">
            {t("empty")}
          </p>
        ) : (
          <ul className="max-h-96 overflow-y-auto divide-y">
            {groupNotifications(items).map((group) => (
              <li key={group.head.id}>
                <NotificationItem
                  group={group}
                  onClick={() => onItemClick(group)}
                />
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}

function NotificationItem({
  group,
  onClick,
}: {
  group: NotificationGroup;
  onClick: () => void;
}) {
  const t = useTranslations("notifications");
  const n = group.head;
  const data = n.data as Record<string, string | number>;
  // A failed run written since runs carry their kind gets a short title and
  // the run's own description as the detail; older rows keep one line.
  const titled = n.type === "run_failed" && data.kind !== undefined;
  const title = titled
    ? t("run_failed_title", data)
    : t(n.type as MessageKey, data);
  const detail = titled ? String(data.description ?? "") : null;
  const body = (
    <>
      <span className="mt-0.5 shrink-0 text-muted-foreground">
        {n.type === "run_failed" || n.type === "jira_push_failed" ? (
          <CircleAlert className="size-4 text-destructive" />
        ) : n.type === "issue_mention" ? (
          <AtSign className="size-4" />
        ) : (
          <CircleDot className="size-4" />
        )}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span data-slot="title" className="text-sm leading-snug">
          {title}
        </span>
        <span
          data-slot="detail"
          className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
        >
          {detail ? (
            <>
              <span className="truncate" title={detail}>
                {detail}
              </span>
              <span aria-hidden>·</span>
            </>
          ) : null}
          <span className="shrink-0">
            <RelativeTime date={n.createdAt} />
          </span>
        </span>
      </span>
      {group.count > 1 ? (
        <Badge variant="secondary" className="shrink-0 tabular-nums">
          {t("more", { count: group.count })}
        </Badge>
      ) : null}
      {!n.readAt ? (
        <span className="mt-1.5 size-2 shrink-0 rounded-full bg-primary" />
      ) : null}
    </>
  );
  const className =
    "flex w-full items-start gap-2.5 px-3 py-2.5 text-start hover:bg-muted/40 transition-colors focus-visible:outline-none focus-visible:bg-muted/40";
  return n.href ? (
    <Link href={n.href} onClick={onClick} className={className}>
      {body}
    </Link>
  ) : (
    <button type="button" onClick={onClick} className={className}>
      {body}
    </button>
  );
}
