import { useInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query";
import {
  Bell,
  BellOff,
  Ellipsis,
  MessageSquareReply,
  Plus,
} from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { RowContextMenu } from "@/components/ui/row-context-menu";
import { Link } from "@/i18n/navigation";
import type { ChatConversationSummary } from "@/lib/chat/types";
import { CHAT_THREADS, chatHref } from "@/lib/nav-path";
import { cn } from "@/lib/utils";
import { chatConversationsQuery, chatThreadsQuery } from "@/web/api/chat";
import { useMe } from "@/web/api/session";
import {
  sortConversations,
  sumUnread,
  unreadOf,
  useConversationName,
} from "./conversation-names";
import { NewMessageDialog } from "./new-message-dialog";
import { UnreadReplies } from "./threads-view";
import { useMute } from "./use-mute";

/**
 * The followed threads, the user's direct conversations and the channels they
 * may open. A bold name has new messages. A number counts the mentions of the
 * user and the replies in threads they follow, in a direct conversation every
 * message. A conversation's menu, on ⋯ and on right-click, mutes it.
 */
export function ConversationList({
  selectedId,
  onOpen,
}: {
  selectedId: string | null;
  /** Goes to a direct conversation that was started or found. */
  onOpen: (conversationId: string) => void;
}) {
  const t = useTranslations("chat");
  // An administrator starts none as somebody else.
  const canStart = !(useMe()?.session.impersonated ?? false);
  const [isStarting, setIsStarting] = React.useState(false);
  const conversations = useSuspenseQuery(chatConversationsQuery()).data;
  const selected = conversations.find((c) => c.id === selectedId);
  const [open, setOpen] = React.useState({
    id: selectedId,
    unread: selected ? unreadOf([selected]).unread : false,
  });
  // Taken as it is when it opens, before reading it changes the mark.
  if (open.id !== selectedId) {
    setOpen({
      id: selectedId,
      unread: selected ? unreadOf([selected]).unread : false,
    });
  }
  const sorted = sortConversations(conversations, open);
  const isDirect = ({ kind }: ChatConversationSummary) => kind === "direct";
  const section = (heading: string, rows: ChatConversationSummary[]) =>
    rows.length > 0 && (
      <>
        <h2 className="px-2 py-1 text-xs font-medium text-muted-foreground not-first-of-type:mt-2">
          {heading}
        </h2>
        <ul className="flex flex-col gap-0.5">
          {rows.map((conversation) => (
            <ConversationRow
              key={conversation.id}
              conversation={conversation}
              isOpen={conversation.id === selectedId}
            />
          ))}
        </ul>
      </>
    );
  return (
    <nav aria-label={t("conversations")} className="flex flex-col gap-0.5">
      {canStart && (
        <>
          <Button
            variant="outline"
            size="sm"
            className="mb-2.5 shrink-0"
            onClick={() => setIsStarting(true)}
          >
            <Plus className="size-4" />
            {t("newMessage")}
          </Button>
          <NewMessageDialog
            open={isStarting}
            onOpenChange={setIsStarting}
            onOpen={onOpen}
          />
        </>
      )}
      <ThreadsRow isOpen={selectedId === CHAT_THREADS} />
      {section(t("directMessages"), sorted.filter(isDirect))}
      {section(
        t("channels"),
        sorted.filter((conversation) => !isDirect(conversation))
      )}
    </nav>
  );
}

// As in the Assistant's list: the ⋯ button lies over the end of the row, which
// makes room for it.
const ROW_CLASS =
  "flex h-8 items-center gap-2 rounded-lg px-2 text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50";
const ROW_WITH_MENU_CLASS =
  "group-hover/row:pe-9 group-focus-within/row:pe-9 group-has-data-popup-open/row:pe-9 pointer-coarse:pe-9";

/** The followed threads, with the number of unread replies in them. */
function ThreadsRow({ isOpen }: { isOpen: boolean }) {
  const t = useTranslations("chat");
  const { data } = useInfiniteQuery(chatThreadsQuery());
  // Unread ones are listed first, so what is loaded has them.
  const { count, isCapped } = sumUnread(
    (data?.pages ?? []).flatMap((page) => page.threads).map((t) => t.unread)
  );
  return (
    <Link
      href={chatHref(CHAT_THREADS)}
      aria-current={isOpen ? "page" : undefined}
      className={cn(
        ROW_CLASS,
        "mb-2",
        count > 0 ? "font-semibold" : "text-muted-foreground",
        isOpen && "bg-muted text-foreground"
      )}
    >
      <MessageSquareReply aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{t("threads")}</span>
      {count > 0 && <UnreadReplies count={count} isCapped={isCapped} />}
    </Link>
  );
}

function ConversationRow({
  conversation,
  isOpen,
}: {
  conversation: ChatConversationSummary;
  isOpen: boolean;
}) {
  const t = useTranslations("chat");
  const name = useConversationName()(conversation);
  // Muting is a write, and those are refused while impersonating.
  const hasMenu = !(useMe()?.session.impersonated ?? false);
  const toggleMute = useMute(conversation);
  const { kind, project, unread, muted } = conversation;
  const isDirect = kind === "direct";
  const { count, isCapped } = unreadOf([conversation]);
  const row = (
    <Link
      href={chatHref(conversation.id)}
      aria-current={isOpen ? "page" : undefined}
      title={project ? `${name} · ${project.key}` : name}
      className={cn(
        ROW_CLASS,
        hasMenu && ROW_WITH_MENU_CLASS,
        isOpen && "bg-muted",
        unread ? "font-semibold" : "text-muted-foreground",
        isOpen && "text-foreground"
      )}
    >
      {/* On the page's side, whatever the script of the name. */}
      <span className="flex min-w-0 flex-1">
        <bdi className="truncate">{name}</bdi>
      </span>
      {unread && <span className="sr-only">{t("unread")}</span>}
      {project && (
        <span className="shrink-0 font-mono text-xs font-normal text-muted-foreground">
          {project.key}
        </span>
      )}
      {muted && (
        <>
          <BellOff aria-hidden className="size-3.5 shrink-0" />
          <span className="sr-only">{t("muted")}</span>
        </>
      )}
      {count > 0 && (
        <Badge className="h-5 min-w-5 shrink-0 px-1.5 tabular-nums">
          <span aria-hidden>{count > 99 ? "99+" : count}</span>
          <span className="sr-only">
            {isCapped
              ? t(isDirect ? "waitingDirectMore" : "waitingMore", {
                  count: count - 1,
                })
              : t(isDirect ? "waitingDirect" : "waiting", { count })}
          </span>
        </Badge>
      )}
    </Link>
  );
  if (!hasMenu) return <li>{row}</li>;
  const items = (
    <DropdownMenuItem onClick={toggleMute}>
      {muted ? <Bell /> : <BellOff />}
      {muted ? t("unmute") : t("mute")}
    </DropdownMenuItem>
  );
  return (
    <RowContextMenu render={<li className="group/row relative" />} menu={items}>
      {row}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t("conversationActions")}
              className="absolute end-1 top-1 opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100"
            />
          }
        >
          <Ellipsis />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">{items}</DropdownMenuContent>
      </DropdownMenu>
    </RowContextMenu>
  );
}
