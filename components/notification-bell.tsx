import {
  AtSign,
  Bell,
  CircleCheck,
  CircleDot,
  CircleX,
  HardDrive,
  MessageSquare,
  MessageSquareShare,
  Settings,
  ShieldQuestionMark,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { failingChecksText } from "@/components/health-check-label";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { TooltipHint } from "@/components/ui/tooltip";
import { useDevicePush } from "@/hooks/use-device-push";
import { Link } from "@/i18n/navigation";
import type { HealthCheck } from "@/lib/health/types";
import type { Notification } from "@/web/api/notifications";
import {
  markAllNotificationsRead,
  markNotificationRead,
} from "@/web/api/notifications";
import { pushOfferDismissed, setPushOfferDismissed } from "@/web/push-device";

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
  | "issue_mention"
  | "issue_commented"
  | "issue_status_changed"
  | "run_failed"
  | "run_succeeded"
  | "jira_push_failed"
  | "server_disk_low"
  | "server_disk_recovered"
  | "environment_down"
  | "environment_recovered"
  | "approval_requested"
  | "chat_shared";

function NotificationIcon({ type }: { type: string }) {
  switch (type) {
    case "run_failed":
    case "jira_push_failed":
      return <CircleX className="size-4 text-destructive" />;
    case "run_succeeded":
    case "server_disk_recovered":
    case "environment_recovered":
      return <CircleCheck className="size-4" />;
    case "server_disk_low":
      return <HardDrive className="size-4 text-destructive" />;
    case "environment_down":
      return <CircleX className="size-4 text-destructive" />;
    case "issue_mention":
      return <AtSign className="size-4" />;
    case "issue_commented":
      return <MessageSquare className="size-4" />;
    case "approval_requested":
      return <ShieldQuestionMark className="size-4 text-primary" />;
    case "chat_shared":
      return <MessageSquareShare className="size-4" />;
    default:
      return <CircleDot className="size-4" />;
  }
}

export function NotificationBell({
  initialNotifications,
  initialUnread,
  userId,
  impersonated,
}: {
  initialNotifications: Notification[];
  initialUnread: number;
  userId: string;
  /** An admin acting as the user, who may not enable push. */
  impersonated: boolean;
}) {
  const t = useTranslations("notifications");

  const [items, setItems] = React.useState(initialNotifications);
  const [unread, setUnread] = React.useState(initialUnread);
  const [open, setOpen] = React.useState(false);
  const popupRef = React.useRef<HTMLDivElement>(null);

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
      <PopoverContent ref={popupRef} align="end" className="w-96 gap-0 p-0">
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
        {impersonated ? null : (
          <PushOffer
            userId={userId}
            onAnswered={() => popupRef.current?.focus()}
          />
        )}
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
        <div className="border-t px-1.5 py-1.5">
          <Link
            href="/account?tab=notifications"
            onClick={() => setOpen(false)}
            className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:bg-muted"
          >
            <Settings className="size-3.5" />
            {t("settings")}
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Offers push on this browser where it can be turned on. It lives in the
 * bell because opening it is when notifications are on the user's mind; the
 * browser's own prompt follows only a click on Enable. "Not now" is final
 * for this browser (Account → Notifications still has the button).
 * `onAnswered` runs as the offer goes away, to keep keyboard focus in the
 * popover when the focused button disappears.
 */
function PushOffer({
  userId,
  onAnswered,
}: {
  userId: string;
  onAnswered: () => void;
}) {
  const t = useTranslations("notifications");
  const tDevice = useTranslations("account.notifications.device");
  const { state, busy, enable } = useDevicePush(userId);
  const [dismissed, setDismissed] = React.useState(pushOfferDismissed);

  if (dismissed || state !== "off") return null;
  return (
    <div
      data-slot="push-offer"
      className="flex flex-col gap-2 border-b bg-muted/40 px-3 py-2.5"
    >
      <p className="text-sm">{t("pushOffer")}</p>
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={busy !== null}
          onClick={async () => {
            const next = await enable();
            if (next === "on") toast.success(tDevice("on"));
            if (next && next !== "off") onAnswered();
          }}
        >
          {busy === "toggle" && <Spinner aria-hidden />}
          {tDevice("enable")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy !== null}
          onClick={() => {
            setPushOfferDismissed(true);
            setDismissed(true);
            onAnswered();
          }}
        >
          {t("pushOfferDismiss")}
        </Button>
      </div>
    </div>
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
  const tAll = useTranslations();
  const n = group.head;
  const data = n.data as Record<string, string | number>;
  // A run written since runs carry their kind gets a short title and the
  // run's own description as the detail; older rows keep one line.
  const titled =
    (n.type === "run_failed" || n.type === "run_succeeded") &&
    data.kind !== undefined;
  const title = titled
    ? t(`${n.type as "run_failed" | "run_succeeded"}_title`, data)
    : t(n.type as MessageKey, data);
  const detail = titled
    ? String(data.description ?? "")
    : n.type === "environment_down"
      ? failingChecksText(
          (n.data as { failing?: HealthCheck[] }).failing ?? [],
          (key, values) => tAll(key as never, values as never)
        )
      : n.type === "chat_shared"
        ? String(data.title || tAll("assistant.untitled"))
        : null;
  const body = (
    <>
      <span className="mt-0.5 shrink-0 text-muted-foreground">
        <NotificationIcon type={n.type} />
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
