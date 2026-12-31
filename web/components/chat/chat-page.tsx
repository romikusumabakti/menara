import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { ArrowLeft, MessagesSquare } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  WORKSPACE_SIDEBAR_PADDING,
  WorkspaceLayout,
} from "@/components/workspace-layout";
import { Link } from "@/i18n/navigation";
import type { ChatConversationSummary } from "@/lib/chat/types";
import { chatHref } from "@/lib/nav-path";
import { cn } from "@/lib/utils";
import { chatConversationsQuery, chatMessagesQuery } from "@/web/api/chat";
import { useMe } from "@/web/api/session";
import { LocaleNotFoundContent } from "@/web/components/locale-fallbacks";
import { ChatComposer } from "./chat-composer";
import { useChatDraft } from "./chat-drafts";
import { ConversationList } from "./conversation-list";
import { useConversationName } from "./conversation-names";
import {
  MessageList,
  type MessageListHandle,
  type OpenAt,
} from "./message-list";
import { useChatMessages } from "./use-chat-window";
import { useMarkRead } from "./use-mark-read";
import { useSendMessage } from "./use-send-message";

/**
 * Team chat: the channels and the open one. Where they do not fit side by
 * side there is one of them at a time, with a way back to the list.
 */
export function ChatPage({
  conversationId,
  messageId,
}: {
  conversationId: string | null;
  /** Opens at this message and marks it for a moment. */
  messageId: string | null;
}) {
  const t = useTranslations("chat");
  const conversations = useSuspenseQuery(chatConversationsQuery()).data;
  return (
    <WorkspaceLayout
      pane={conversationId ? "main" : "sidebar"}
      sidebar={
        <div
          className={cn(
            "min-h-0 flex-1 overflow-y-auto",
            WORKSPACE_SIDEBAR_PADDING
          )}
        >
          <ConversationList selectedId={conversationId} />
        </div>
      }
    >
      {conversationId ? (
        <ConversationPane
          // Every opening is a new one, also of a message in the same channel.
          key={`${conversationId}/${messageId ?? ""}`}
          conversationId={conversationId}
          conversation={conversations.find((c) => c.id === conversationId)}
          messageId={messageId}
        />
      ) : (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <MessagesSquare />
            </EmptyMedia>
            <EmptyTitle>
              <h1>{t("title")}</h1>
            </EmptyTitle>
            <EmptyDescription>{t("chooseConversation")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </WorkspaceLayout>
  );
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Read up to here as far as this person is concerned. Without a marker the
 * last 7 days are unread, as the server counts: the smallest id of that time.
 */
function readMarkerOf(
  conversation: ChatConversationSummary | undefined
): string | null {
  if (conversation?.lastReadId) return conversation.lastReadId;
  if (!conversation?.unread) return null;
  const time = (Date.now() - WEEK_MS).toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-000000000000`;
}

function ConversationPane({
  conversationId,
  conversation,
  messageId,
}: {
  conversationId: string;
  /** Undefined when it is not in the list: no longer, or not yet. */
  conversation: ChatConversationSummary | undefined;
  messageId: string | null;
}) {
  const t = useTranslations("chat");
  const client = useQueryClient();
  const nameOf = useConversationName();
  const impersonated = useMe()?.session.impersonated ?? false;
  // As it was when the conversation opened: reading moves the marker.
  const [lastReadId] = React.useState(() => readMarkerOf(conversation));
  const [hasUnread] = React.useState(conversation?.unread ?? false);
  const [opening, setOpening] = React.useState<{
    /** Every opening is a new list. */
    count: number;
    around?: string;
    openAt: OpenAt;
  }>(() => {
    if (messageId) {
      return { count: 0, around: messageId, openAt: { messageId } };
    }
    if (conversation?.unread && lastReadId) {
      return { count: 0, around: lastReadId, openAt: "unread" };
    }
    return { count: 0, openAt: "end" };
  });
  const loaded = useChatMessages(conversationId, opening.around);
  const { pending, retry, discard } = useSendMessage(conversationId);
  const draft = useChatDraft(conversationId);
  const onRead = useMarkRead(conversationId, lastReadId, !impersonated);
  const list = React.useRef<MessageListHandle>(null);

  if (loaded.notFound) return <LocaleNotFoundContent />;

  // Read anew: what is kept as the end may lack more than one request brings.
  const openEnd = () => {
    const { queryKey } = chatMessagesQuery(conversationId);
    void client.resetQueries({ queryKey, exact: true });
    setOpening(({ count }) => ({ count: count + 1, openAt: "end" }));
  };
  const name = conversation ? nameOf(conversation) : t("title");
  return (
    <>
      <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4 sm:px-6">
        <Button
          variant="ghost"
          size="icon-sm"
          nativeButton={false}
          aria-label={t("back")}
          className="-ms-2 @3xl/page:hidden"
          render={<Link href={chatHref(null)} />}
        >
          <ArrowLeft className="rtl:rotate-180" />
        </Button>
        <h1 className="min-w-0 truncate text-sm font-semibold" title={name}>
          <bdi>{name}</bdi>
        </h1>
        {conversation?.project && (
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            {conversation.project.key}
          </span>
        )}
      </header>
      <MessageList
        key={opening.count}
        ref={list}
        label={t("messagesIn", { name })}
        window={loaded}
        lastReadId={hasUnread ? lastReadId : null}
        openAt={opening.openAt}
        unsent={{
          pending,
          retry,
          discard,
          edit: (message) => {
            draft.restore(message.body);
            discard(message.nonce);
          },
        }}
        empty={<NothingYet conversation={conversation} />}
        onRead={onRead}
        onToEnd={openEnd}
      />
      <div className="mx-auto w-full max-w-3xl shrink-0 px-4 pb-4 sm:px-6">
        {impersonated ? (
          <p
            role="note"
            className="rounded-2xl border bg-muted/50 px-4 py-3 text-center text-sm text-muted-foreground"
          >
            {t("impersonated")}
          </p>
        ) : (
          <ChatComposer
            conversationId={conversationId}
            autoFocus
            label={t("writeTo", { name })}
            onSent={() => (loaded.hasNewer ? openEnd() : list.current?.toEnd())}
          />
        )}
      </div>
    </>
  );
}

function NothingYet({
  conversation,
}: {
  conversation: ChatConversationSummary | undefined;
}) {
  const t = useTranslations("chat");
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <MessagesSquare />
        </EmptyMedia>
        <EmptyTitle>{t("empty")}</EmptyTitle>
        <EmptyDescription>
          {conversation?.project
            ? t("emptyProject", { project: conversation.project.name })
            : t("emptyGeneral")}
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}
