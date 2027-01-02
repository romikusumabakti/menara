import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Bell, BellOff, MessagesSquare } from "lucide-react";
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
import { Skeleton } from "@/components/ui/skeleton";
import { TooltipHint } from "@/components/ui/tooltip";
import { WorkspaceLayout } from "@/components/workspace-layout";
import { Link, useRouter } from "@/i18n/navigation";
import { unreadSince } from "@/lib/chat/marker";
import type { ChatConversationSummary } from "@/lib/chat/types";
import { CHAT_THREADS, type ChatSearchAddress, chatHref } from "@/lib/nav-path";
import {
  chatConversationsQuery,
  chatMessagesQuery,
  chatUnlistedQuery,
} from "@/web/api/chat";
import { type IssueProject, listIssueProjectsQuery } from "@/web/api/home";
import { useMe } from "@/web/api/session";
import { LocaleNotFoundContent } from "@/web/components/locale-fallbacks";
import { HomeIssueDialogProvider } from "@/web/routes/$locale/_app/-components/home/home-issue-dialog";
import { markChatRead } from "./chat-actions";
import { setReading } from "./chat-live";
import { ChatSearchContext, useChatHref } from "./chat-search-context";
import { ChatSidebar } from "./chat-sidebar";
import { useConversationName } from "./conversation-names";
import { useStable } from "./message-actions";
import { LoadError, MessagesSkeleton, type OpenAt } from "./message-list";
import { MessagePane, type MessagePaneHandle } from "./message-pane";
import { useReopened } from "./open-at-unread";
import { PaneHeader } from "./pane-header";
import { ThreadPane } from "./thread-pane";
import { ThreadsView } from "./threads-view";
import { useChatMessages } from "./use-chat-window";
import { useMarkRead } from "./use-mark-read";
import { useMute } from "./use-mute";

/** The page's address: a conversation, a thread in it, a message in either. */
type Address = {
  /** `CHAT_THREADS` for the list of followed threads. */
  conversationId: string | null;
  /** The first message of the open thread. */
  threadId: string | null;
  /** Opens at this message and marks it for a moment: in the thread, if any. */
  messageId: string | null;
};

/**
 * Counts the openings of the channel: another channel, or a message in the
 * same one. A thread that opens or closes beside it leaves it as it is.
 */
function useChannelOpening({ conversationId, threadId, messageId }: Address) {
  const [last, setLast] = React.useState({
    conversationId,
    threadId,
    messageId,
    /** Where the channel itself was opened. */
    at: threadId ? null : messageId,
    count: 0,
  });
  if (
    last.conversationId === conversationId &&
    last.threadId === threadId &&
    last.messageId === messageId
  ) {
    return last;
  }
  const isOther = last.conversationId !== conversationId;
  const at = threadId ? (isOther ? null : last.at) : messageId;
  // Without a message it is the end that is asked for, unless a thread closed.
  const isAnew = isOther || (at !== last.at && !(at === null && last.threadId));
  const next = {
    conversationId,
    threadId,
    messageId,
    at,
    count: last.count + (isAnew ? 1 : 0),
  };
  setLast(next);
  return next;
}

type OpenConversation =
  | {
      status: "open";
      conversation: ChatConversationSummary;
      /** False for a direct one without messages. */
      isListed: boolean;
    }
  /** Not known yet. */
  | { status: "pending" }
  /** It does not exist, or not for this person. */
  | { status: "closed" }
  | { status: "failed"; retry: () => void };

/**
 * The conversation at this address; null without one. A direct one without
 * messages is in no list: what it is made of is read on its own then. What was
 * known when it was listed stays for as long as the page shows it, as who is
 * not active any more or deleted is told only there.
 */
function useOpenConversation(id: string | null): OpenConversation | null {
  const myId = useMe()?.user.id;
  const list = useSuspenseQuery(chatConversationsQuery()).data;
  const listed = list.find((c) => c.id === id);
  const unlisted = useQuery({
    ...chatUnlistedQuery(id ?? ""),
    enabled: id !== null && !listed,
  });
  const [last, setLast] = React.useState(listed);
  if (listed && listed !== last) setLast(listed);
  if (id === null) return null;
  if (listed) return { status: "open", conversation: listed, isListed: true };
  const known = last?.id === id ? last : undefined;
  const answer = unlisted.data;
  if (answer === "closed") return { status: "closed" };
  if (answer && answer !== "listed") {
    const people = answer.filter((person) => person.id !== myId);
    const readOnly = people.length > 0 ? null : "noOneLeft";
    const conversation: ChatConversationSummary = known
      ? { ...known, readOnly: known.kind === "direct" ? readOnly : null }
      : {
          id,
          kind: "direct",
          project: null,
          people,
          deletedCount: 0,
          readOnly,
          muted: false,
          unread: false,
          count: 0,
          lastReadId: null,
          lastMessageAt: null,
        };
    return { status: "open", conversation, isListed: false };
  }
  // It left the list while it is open, and that is all that is known so far.
  if (known) return { status: "open", conversation: known, isListed: false };
  if (unlisted.isError && !unlisted.isFetching) {
    return { status: "failed", retry: () => void unlisted.refetch() };
  }
  return { status: "pending" };
}

const NO_PROJECTS: IssueProject[] = [];

/** The open conversation's name before the app's in the tab, while it is. */
function useTabTitle(name: string | undefined) {
  React.useEffect(() => {
    if (!name) return;
    const app = document.title;
    document.title = `${name} · ${app}`;
    return () => {
      document.title = app;
    };
  }, [name]);
}

/**
 * Team chat: the conversations, the open one or the followed threads, and
 * beside a conversation one of its threads. Where they do not fit side by side
 * there is one of them at a time, with a way back.
 */
export function ChatPage({
  conversationId,
  threadId: thread = null,
  messageId,
  search = null,
}: Pick<Address, "conversationId" | "messageId"> &
  Partial<Address> & {
    /** Its results are shown in place of the conversations. */
    search?: ChatSearchAddress | null;
  }) {
  const t = useTranslations("chat");
  const router = useRouter();
  const nameOf = useConversationName();
  const isChannel = conversationId !== null && conversationId !== CHAT_THREADS;
  const opened = useOpenConversation(isChannel ? conversationId : null);
  const conversation =
    opened?.status === "open" ? opened.conversation : undefined;
  const name = conversation ? nameOf(conversation) : t("title");
  useTabTitle(conversation && name);
  const threadId = isChannel ? thread : null;
  // Nothing to read or write beside what is not known.
  const aside = conversation && threadId;
  const channel = useChannelOpening({ conversationId, threadId, messageId });
  const reopened = useReopened(conversationId, threadId);

  const channelPane = React.useRef<MessagePaneHandle>(null);
  const threadPane = React.useRef<MessagePaneHandle>(null);
  // Nothing waits for it: until it is there, no message offers an issue.
  const issueProjects =
    useQuery({ ...listIssueProjectsQuery(), retryOnMount: false }).data ??
    NO_PROJECTS;
  const openThread = useStable((id: string) => {
    if (id === threadId) threadPane.current?.focus();
    else router.push(chatHref(conversationId, { threadId: id, search }));
  });
  const setSearch = useStable((search: ChatSearchAddress | null) => {
    // In place: what is typed is no step to go back to.
    const href = chatHref(conversationId, { threadId, messageId, search });
    void router.replace(href, { scroll: false });
  });
  const openDirect = useStable((id: string) => {
    if (id === conversationId && !threadId) channelPane.current?.focus();
    else router.push(chatHref(id));
  });
  // The thread closed with what had the focus: back to its message.
  const closed = React.useRef(threadId);
  React.useEffect(() => {
    const before = closed.current;
    closed.current = threadId;
    if (!before || threadId) return;
    const focused = document.activeElement;
    if (!focused || focused === document.body) {
      channelPane.current?.focusMessage(before);
    }
  }, [threadId]);

  return (
    <ChatSearchContext value={search}>
      <HomeIssueDialogProvider projects={issueProjects} defaultTarget={null}>
        <WorkspaceLayout
          pane={aside ? "aside" : conversationId ? "main" : "sidebar"}
          sidebar={
            <ChatSidebar
              selectedId={conversationId}
              messageId={messageId}
              onOpen={openDirect}
              search={search}
              onSearch={setSearch}
            />
          }
          aside={
            aside && (
              <ThreadPane
                key={`${threadId}/${messageId ?? ""}/${reopened.thread}`}
                ref={threadPane}
                conversationId={conversation.id}
                conversation={conversation}
                name={name}
                rootId={aside}
                messageId={messageId}
              />
            )
          }
        >
          {opened?.status === "pending" ? (
            // Its name, and whether it is private, first.
            <>
              <PaneHeader>
                <Skeleton className="h-4 w-40" />
              </PaneHeader>
              <MessagesSkeleton label={t("title")} />
            </>
          ) : opened?.status === "failed" ? (
            <>
              <PaneHeader>
                <h1 className="text-sm font-semibold">{t("title")}</h1>
              </PaneHeader>
              <LoadError onRetry={opened.retry} />
            </>
          ) : opened?.status === "closed" ? (
            <ConversationNotFound />
          ) : opened ? (
            <ConversationPane
              key={`${channel.count}/${reopened.channel}`}
              ref={channelPane}
              conversation={opened.conversation}
              isListed={opened.isListed}
              name={name}
              messageId={channel.at}
              // The thread's own box takes it then.
              autoFocus={!threadId}
              openThread={openThread}
            />
          ) : conversationId ? (
            <ThreadsView />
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
      </HomeIssueDialogProvider>
    </ChatSearchContext>
  );
}

/**
 * Read up to here as far as this person is concerned; null when nothing was
 * missed. A muted channel never counts as unread, so whether something was
 * missed there shows only in its messages.
 */
function readMarkerOf(conversation: ChatConversationSummary): string | null {
  if (!(conversation.unread || conversation.muted)) return null;
  return conversation.lastReadId ?? unreadSince(conversation.kind);
}

function ConversationNotFound() {
  const t = useTranslations("chat");
  const chatHref = useChatHref();
  return (
    <LocaleNotFoundContent
      action={
        // The list is not beside it on a narrow page.
        <Button
          render={<Link href={chatHref(null)} />}
          nativeButton={false}
          className="mt-2"
        >
          {t("back")}
        </Button>
      }
    />
  );
}

function ConversationPane({
  conversation,
  isListed,
  name,
  messageId,
  autoFocus,
  openThread,
  ref,
}: {
  conversation: ChatConversationSummary;
  /** False for a direct one without messages. */
  isListed: boolean;
  name: string;
  messageId: string | null;
  autoFocus: boolean;
  openThread: (rootId: string) => void;
  ref?: React.Ref<MessagePaneHandle>;
}) {
  const conversationId = conversation.id;
  const t = useTranslations("chat");
  const client = useQueryClient();
  const impersonated = useMe()?.session.impersonated ?? false;
  // As it was when the conversation opened: reading moves the marker.
  const [missedAfter] = React.useState(() => readMarkerOf(conversation));
  const [lastReadId] = React.useState(conversation.lastReadId ?? missedAfter);
  const [opening, setOpening] = React.useState<{
    /** Every opening is a new list. */
    count: number;
    around?: string;
    openAt: OpenAt;
  }>(() => {
    if (messageId) {
      return { count: 0, around: messageId, openAt: { messageId } };
    }
    if (missedAfter) {
      return { count: 0, around: missedAfter, openAt: "unread" };
    }
    return { count: 0, openAt: "end" };
  });
  const loaded = useChatMessages(conversationId, opening.around);
  const onRead = useMarkRead(
    markChatRead,
    conversationId,
    lastReadId,
    !impersonated,
    setReading
  );

  if (loaded.notFound) return <ConversationNotFound />;

  const isDirect = conversation.kind === "direct";
  // Read anew: what is kept as the end may lack more than one request brings.
  const openEnd = () => {
    const { queryKey } = chatMessagesQuery(conversationId);
    void client.resetQueries({ queryKey, exact: true });
    setOpening(({ count }) => ({ count: count + 1, openAt: "end" }));
  };
  return (
    <>
      <PaneHeader>
        <h1 className="min-w-0 truncate text-sm font-semibold" title={name}>
          <bdi>{name}</bdi>
        </h1>
        {conversation.project && (
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            {conversation.project.key}
          </span>
        )}
        {isListed && !impersonated && (
          <MuteButton conversation={conversation} />
        )}
      </PaneHeader>
      <MessagePane
        ref={ref}
        conversationId={conversationId}
        conversation={conversation}
        window={loaded}
        opening={opening}
        lastReadId={missedAfter}
        label={t(isDirect ? "messagesWith" : "messagesIn", { name })}
        empty={<NothingYet conversation={conversation} />}
        intro={isDirect && t("directPrivate")}
        onRead={onRead}
        onToEnd={openEnd}
        composer={{ label: t("writeTo", { name }), autoFocus }}
        openThread={openThread}
      />
    </>
  );
}

function MuteButton({
  conversation,
}: {
  conversation: ChatConversationSummary;
}) {
  const t = useTranslations("chat");
  const toggle = useMute(conversation);
  const label = conversation.muted ? t("unmute") : t("mute");
  return (
    <TooltipHint label={label}>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={label}
        className="ms-auto -me-2 text-muted-foreground"
        onClick={toggle}
      >
        {conversation.muted ? <BellOff /> : <Bell />}
      </Button>
    </TooltipHint>
  );
}

function NothingYet({
  conversation,
}: {
  conversation: ChatConversationSummary;
}) {
  const t = useTranslations("chat");
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <MessagesSquare />
        </EmptyMedia>
        <EmptyTitle>{t("empty")}</EmptyTitle>
        {conversation.project && (
          <EmptyDescription>
            {t("emptyProject", { project: conversation.project.name })}
          </EmptyDescription>
        )}
        {conversation.kind === "general" && (
          <EmptyDescription>{t("emptyGeneral")}</EmptyDescription>
        )}
        {conversation.kind === "direct" && (
          <EmptyDescription>{t("directPrivate")}</EmptyDescription>
        )}
      </EmptyHeader>
    </Empty>
  );
}
