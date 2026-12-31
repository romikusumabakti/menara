import { useSuspenseQuery } from "@tanstack/react-query";
import { BellOff } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
import { Link } from "@/i18n/navigation";
import type { ChatConversationSummary } from "@/lib/chat/types";
import { chatHref } from "@/lib/nav-path";
import { cn } from "@/lib/utils";
import { chatConversationsQuery } from "@/web/api/chat";
import {
  sortConversations,
  unreadOf,
  useConversationName,
} from "./conversation-names";

/**
 * The channels the user may open. A bold name has new messages, a number
 * counts the mentions of the user and the replies in threads they follow.
 */
export function ConversationList({
  selectedId,
}: {
  selectedId: string | null;
}) {
  const t = useTranslations("chat");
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
  return (
    <nav aria-label={t("conversations")} className="flex flex-col gap-0.5">
      <h2 className="px-2 py-1 text-xs font-medium text-muted-foreground">
        {t("channels")}
      </h2>
      <ul className="flex flex-col gap-0.5">
        {sortConversations(conversations, open).map((conversation) => (
          <li key={conversation.id}>
            <ConversationRow
              conversation={conversation}
              isOpen={conversation.id === selectedId}
            />
          </li>
        ))}
      </ul>
    </nav>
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
  const { project, count, unread, muted } = conversation;
  return (
    <Link
      href={chatHref(conversation.id)}
      aria-current={isOpen ? "page" : undefined}
      title={project ? `${name} · ${project.key}` : name}
      className={cn(
        "flex h-8 items-center gap-2 rounded-lg px-2 text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50",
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
          <span className="sr-only">{t("waiting", { count })}</span>
        </Badge>
      )}
    </Link>
  );
}
