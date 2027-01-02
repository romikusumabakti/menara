import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, MessageSquareOff, X } from "lucide-react";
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
import { Link } from "@/i18n/navigation";
import { defaultReadMarker } from "@/lib/chat/marker";
import type { ChatConversationSummary } from "@/lib/chat/types";
import { chatThreadQuery } from "@/web/api/chat";
import { useMe } from "@/web/api/session";
import { markChatThreadRead } from "./chat-actions";
import { setReading } from "./chat-live";
import { useChatHref } from "./chat-search-context";
import type { OpenAt } from "./message-list";
import { MessagePane, type MessagePaneHandle } from "./message-pane";
import { useChatThread } from "./use-chat-window";
import { useMarkRead } from "./use-mark-read";

/**
 * One thread beside its channel: the first message, its replies and a box for
 * more. A thread that is gone, or not this person's to open, says so here and
 * leaves the channel alone. Mount one per opening (`key`).
 */
export function ThreadPane({
  conversationId,
  conversation,
  name,
  rootId,
  messageId,
  ref,
}: {
  conversationId: string;
  conversation: ChatConversationSummary;
  /** The channel's. */
  name: string;
  rootId: string;
  /** Opens at this reply and marks it for a moment. */
  messageId: string | null;
  ref?: React.Ref<MessagePaneHandle>;
}) {
  const t = useTranslations("chat");
  const titleId = React.useId();
  const section = React.useRef<HTMLElement>(null);
  const thread = useChatThread(rootId);
  // A thread is at home in its own channel only.
  const isGone =
    thread.notFound ||
    (thread.root !== null && thread.root.conversationId !== conversationId);

  // What was pressed to open it is not in it, and on a narrow page not even on
  // screen any more; the same when a deletion empties it. The box takes over.
  // biome-ignore lint/correctness/useExhaustiveDependencies: when it opens and when it is gone
  React.useEffect(() => {
    if (!section.current?.contains(document.activeElement)) {
      section.current?.focus({ preventScroll: true });
    }
  }, [isGone]);

  const back = useChatHref()(conversationId);
  return (
    <section
      ref={section}
      tabIndex={-1}
      aria-labelledby={titleId}
      data-slot="chat-thread"
      className="flex min-h-0 flex-1 flex-col outline-none"
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4 sm:px-6 @5xl/page:px-4">
        <Button
          variant="ghost"
          size="icon-sm"
          nativeButton={false}
          aria-label={t("backToChannel", { name })}
          className="-ms-2 @5xl/page:hidden"
          render={<Link href={back} />}
        >
          <ArrowLeft className="rtl:rotate-180" />
        </Button>
        <h2 id={titleId} className="shrink-0 text-sm font-semibold">
          {t("thread")}
        </h2>
        <span className="flex min-w-0 flex-1 text-xs text-muted-foreground">
          <bdi className="truncate" title={name}>
            {name}
          </bdi>
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          nativeButton={false}
          aria-label={t("closeThread")}
          className="-me-2 @max-5xl/page:hidden"
          render={<Link href={back} />}
        >
          <X />
        </Button>
      </header>
      {isGone ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <MessageSquareOff />
            </EmptyMedia>
            <EmptyTitle>{t("threadGone")}</EmptyTitle>
            <EmptyDescription>{t("threadGoneHint")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ThreadMessages
          ref={ref}
          conversationId={conversationId}
          conversation={conversation}
          rootId={rootId}
          messageId={messageId}
          thread={thread}
        />
      )}
    </section>
  );
}

type Opening = {
  count: number;
  openAt: OpenAt;
  /** Loaded back to here before it is shown; null for the end. */
  from: string | null;
  lastReadId: string | null;
};

function ThreadMessages({
  conversationId,
  conversation,
  rootId,
  messageId,
  thread,
  ref,
}: {
  conversationId: string;
  conversation: ChatConversationSummary;
  rootId: string;
  messageId: string | null;
  thread: ReturnType<typeof useChatThread>;
  ref?: React.Ref<MessagePaneHandle>;
}) {
  const t = useTranslations("chat");
  const client = useQueryClient();
  const impersonated = useMe()?.session.impersonated ?? false;
  const { root, messages, hasOlder, error, isFetching, loadOlder } = thread;
  const [opening, setOpening] = React.useState<Opening | null>(null);
  // Where it opens is taken once, and not from a copy kept from before: that
  // one does not know what was missed.
  if (!opening && root && !isFetching) {
    const lastReadId = root.following
      ? (thread.lastReadId ?? defaultReadMarker())
      : null;
    // A link to the first message is one to the thread.
    const target = messageId && messageId > rootId ? messageId : null;
    setOpening({
      count: 0,
      openAt: target ? { messageId: target } : lastReadId ? "unread" : "end",
      from: target ?? lastReadId,
      lastReadId,
    });
  }

  // The server gives the newest replies: an older place takes further pages.
  const [isReady, setIsReady] = React.useState(false);
  const first = messages[0];
  const isMissing =
    hasOlder && !!opening?.from && !!first && first.id > opening.from;
  if (opening && !isMissing && !isReady) setIsReady(true);
  React.useEffect(() => {
    if (!isReady && isMissing && !error) void loadOlder();
  });

  const onRead = useMarkRead(
    markChatThreadRead,
    rootId,
    opening?.lastReadId ?? null,
    // After a failure the end is shown, without what was missed before it.
    isReady && !impersonated && (root?.following ?? false),
    setReading
  );
  // As in the channel: read anew, what is kept may lack the newest ones.
  const openEnd = () => {
    const { queryKey } = chatThreadQuery(rootId);
    void client.resetQueries({ queryKey, exact: true });
    setOpening((now) => ({
      count: (now?.count ?? 0) + 1,
      openAt: "end",
      from: null,
      lastReadId: now?.lastReadId ?? null,
    }));
  };
  return (
    <MessagePane
      ref={ref}
      conversationId={conversationId}
      conversation={conversation}
      rootId={rootId}
      window={
        isReady || error ? thread : { ...thread, messages: [], isPending: true }
      }
      root={root ?? undefined}
      opening={opening ?? { count: 0, openAt: "end" }}
      lastReadId={opening?.lastReadId ?? null}
      label={t("repliesTo")}
      onRead={onRead}
      onToEnd={openEnd}
      composer={{ label: t("writeReply"), autoFocus: true }}
      closed={root?.deleted ? t("threadClosed") : null}
      openThread={null}
    />
  );
}
