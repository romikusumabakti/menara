import { useQueryClient } from "@tanstack/react-query";
import {
  AtSign,
  Bell,
  Check,
  CircleCheck,
  CircleDot,
  CircleX,
  HardDrive,
  MessageSquare,
  MessageSquareReply,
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
import { useBell } from "@/hooks/use-bell";
import { useDevicePush } from "@/hooks/use-device-push";
import { Link } from "@/i18n/navigation";
import type { ChatNotice } from "@/lib/chat/types";
import { UNREAD_CAP } from "@/lib/chat/unread-cap";
import type { HealthCheck } from "@/lib/health/types";
import { cn } from "@/lib/utils";
import {
  type BellRow,
  isChatNotice,
  type Notification,
} from "@/web/api/notifications";
import { useConversationName } from "@/web/components/chat/conversation-names";
import { openAtUnread } from "@/web/components/chat/open-at-unread";
import { pushOfferDismissed, setPushOfferDismissed } from "@/web/push-device";

type NotificationGroup = {
  head: BellRow;
  ids: string[];
  count: number;
};

const isUnread = (row: BellRow) => isChatNotice(row) || !row.readAt;

/**
 * Collapse runs of consecutive unread notifications with the same type and
 * link (a deploy failing again and again) into one item, as the Home
 * attention strip does. Read items always stand alone, and so does a row of
 * team chat, which counts for itself.
 */
export function groupNotifications(items: BellRow[]): NotificationGroup[] {
  const groups: NotificationGroup[] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (
      last &&
      !isChatNotice(item) &&
      !isChatNotice(last.head) &&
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
    case "chat_mention":
      return <AtSign className="size-4" />;
    case "issue_commented":
    case "chat_direct":
      return <MessageSquare className="size-4" />;
    case "chat_reply":
      return <MessageSquareReply className="size-4" />;
    case "approval_requested":
      return <ShieldQuestionMark className="size-4 text-primary" />;
    case "chat_shared":
      return <MessageSquareShare className="size-4" />;
    default:
      return <CircleDot className="size-4" />;
  }
}

export function NotificationBell({
  userId,
  impersonated,
}: {
  userId: string;
  /** An admin acting as the user, who may not enable push or clear chat. */
  impersonated: boolean;
}) {
  const t = useTranslations("notifications");
  const client = useQueryClient();
  const bell = useBell(impersonated);
  const { rows, unread } = bell;
  const [open, setOpen] = React.useState(false);
  const popupRef = React.useRef<HTMLDivElement>(null);

  // The link navigates on its own (so middle-click and new tab work); the
  // click closes the popover and marks the group read. Not a row of chat:
  // that goes when the messages are read.
  function onItemClick(
    event: React.MouseEvent,
    { head, ids }: NotificationGroup
  ) {
    setOpen(false);
    if (!isChatNotice(head)) {
      if (!head.readAt) void bell.markRead(ids);
      return;
    }
    // In another tab it opens anew anyway.
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    openAtUnread(client, {
      conversationId: head.conversation.id,
      rootId: head.rootId,
    });
  }

  // Somebody may take a row that went for one that is read, in chat too.
  const sayChatStaysUnread = () =>
    toast.success(t("chatStaysUnread"), { id: "chat-stays-unread" });

  async function onMark(button: HTMLElement, { head, ids }: NotificationGroup) {
    // The button goes, and a row of chat with it: the focus moves on.
    const row = button.closest("li");
    const next = isChatNotice(head)
      ? (row?.nextElementSibling ?? row?.previousElementSibling)
      : row;
    (
      next?.querySelector<HTMLElement>("a, button") ?? popupRef.current
    )?.focus();
    if ((await bell.markRead(ids)) && isChatNotice(head)) sayChatStaysUnread();
  }

  async function onMarkAll() {
    const hasChat = rows.some((row) => isChatNotice(row) && bell.canClear(row));
    popupRef.current?.focus();
    if ((await bell.markAllRead()) && hasChat) sayChatStaysUnread();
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
      <PopoverContent
        ref={popupRef}
        align="end"
        className="w-96 max-w-(--available-width) gap-0 p-0"
      >
        <div className="flex items-center justify-between px-3 py-2.5 border-b">
          <span className="text-sm font-medium">{t("title")}</span>
          {bell.canClearAny ? (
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
        {rows.length === 0 ? (
          <p className="px-3 py-8 text-center text-sm text-muted-foreground">
            {t("empty")}
          </p>
        ) : (
          <ul className="max-h-96 overflow-y-auto divide-y">
            {groupNotifications(rows).map((group) => (
              <NotificationItem
                key={group.head.id}
                group={group}
                onClick={(event) => onItemClick(event, group)}
                onMark={
                  isUnread(group.head) && bell.canClear(group.head)
                    ? (button) => void onMark(button, group)
                    : undefined
                }
              />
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

/** What a notification says, and below it about what, if that is not in it. */
function useNotificationText(n: Notification): {
  title: string;
  detail: string | null;
} {
  const t = useTranslations("notifications");
  const tAll = useTranslations();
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
  return { title, detail };
}

/** Who wrote how much, and where; never the text. */
function useChatNoticeText(n: ChatNotice): {
  title: React.ReactNode;
  detail: string;
} {
  const t = useTranslations("notifications");
  const tChat = useTranslations("chat");
  const tPeople = useTranslations("people");
  const nameOf = useConversationName();

  const [first, second] = n.people.map((person) => person.name);
  const person = (chunks: React.ReactNode) => <bdi>{chunks}</bdi>;
  const from =
    first && second && n.peopleCount === 2
      ? t.rich("chat_from_two", { first, second, person })
      : t.rich("chat_from", {
          // Of several who are gone the server makes one.
          name: first ?? tPeople("deletedUser"),
          others: Math.max(0, n.peopleCount - 1),
          person,
        });
  // In a thread, others can have replied without mentioning the person.
  const key =
    n.type === "chat_mention"
      ? n.rootId && n.count > 1
        ? "chat_mention_thread"
        : "chat_mention"
      : n.rootId
        ? "chat_reply"
        : "chat_direct";
  const isMore = n.count >= UNREAD_CAP;
  const title = t.rich(key, {
    from: () => from,
    people: n.peopleCount,
    count: isMore ? UNREAD_CAP - 1 : n.count,
    more: isMore ? "yes" : "no",
  });

  // One between two would only repeat who wrote.
  const { kind, people, deletedCount } = n.conversation;
  const isPair = kind === "direct" && people.length + deletedCount === 1;
  const place = isPair ? tChat("directUnnamed") : nameOf(n.conversation);
  return {
    title,
    detail: n.rootId ? `${tChat("thread")} · ${place}` : place,
  };
}

type ItemProps = {
  group: NotificationGroup;
  onClick: (event: React.MouseEvent) => void;
  /** Without, it cannot be marked read, or is. Gets the button pressed. */
  onMark?: (button: HTMLElement) => void;
};

function NotificationItem(props: ItemProps) {
  const { head } = props.group;
  return isChatNotice(head) ? (
    <ChatItem {...props} notice={head} />
  ) : (
    <OtherItem {...props} notification={head} />
  );
}

function ChatItem({ notice, ...row }: ItemProps & { notice: ChatNotice }) {
  return <ItemRow {...row} {...useChatNoticeText(notice)} />;
}

function OtherItem({
  notification,
  ...row
}: ItemProps & { notification: Notification }) {
  return <ItemRow {...row} {...useNotificationText(notification)} />;
}

function ItemRow({
  group,
  onClick,
  onMark,
  title,
  detail,
}: ItemProps & { title: React.ReactNode; detail: string | null }) {
  const t = useTranslations("notifications");
  const titleId = React.useId();
  const n = group.head;
  const dot = "size-2 shrink-0 rounded-full bg-primary";
  const body = (
    <>
      <span className="mt-0.5 shrink-0 text-muted-foreground">
        <NotificationIcon type={n.type} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span
          id={titleId}
          data-slot="title"
          className="text-sm leading-snug break-words"
        >
          {title}
        </span>
        <span
          data-slot="detail"
          className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
        >
          {detail ? (
            <>
              <bdi className="truncate" title={detail}>
                {detail}
              </bdi>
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
      {/* The button beside the link lies over its place. */}
      {isUnread(n) ? (
        <span className={cn("mt-1.5", dot, onMark && "invisible")} />
      ) : null}
    </>
  );
  const className =
    "flex w-full items-start gap-2.5 px-3 py-2.5 text-start focus-visible:outline-none focus-visible:bg-muted/40";
  return (
    <li className="relative transition-colors hover:bg-muted/40">
      {n.href ? (
        <Link href={n.href} onClick={onClick} className={className}>
          {body}
        </Link>
      ) : (
        <button type="button" onClick={onClick} className={className}>
          {body}
        </button>
      )}
      {onMark ? (
        <TooltipHint label={t("markRead")}>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("markRead")}
            aria-describedby={titleId}
            className="group/mark absolute end-1 top-2"
            onClick={(event) => onMark(event.currentTarget)}
          >
            <span
              className={cn(
                dot,
                "group-hover/mark:hidden group-focus-visible/mark:hidden"
              )}
            />
            <Check className="hidden group-hover/mark:block group-focus-visible/mark:block" />
          </Button>
        </TooltipHint>
      ) : null}
    </li>
  );
}
