import { useInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query";
import { MessageSquareReply } from "lucide-react";
import { useTranslations } from "use-intl";
import { useTimeAgoText } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { UserAvatar } from "@/components/user/user-avatar";
import { Link } from "@/i18n/navigation";
import type { ChatThreadSummary } from "@/lib/chat/types";
import { markdownToPlainText } from "@/lib/knowledge-text";
import { chatConversationsQuery, chatThreadsQuery } from "@/web/api/chat";
import { useChatHref } from "./chat-search-context";
import { sumUnread, useConversationName } from "./conversation-names";
import { useFilesText } from "./message-files";
import { MessagesSkeleton } from "./message-list";
import { PaneHeader } from "./pane-header";
import { SystemAvatar, systemOf, useSystemWords } from "./system-message";
import { useViaText } from "./use-via-text";

/** As much of a message as two lines can show. */
const EXCERPT_CHARS = 300;

/**
 * The threads the user follows, in every channel: those with unread replies
 * first, then by their last reply. A row opens the thread beside its channel.
 */
export function ThreadsView() {
  const t = useTranslations("chat");
  const { data, error, refetch, hasNextPage, fetchNextPage, isFetching } =
    useInfiniteQuery(chatThreadsQuery());
  const threads = data?.pages.flatMap((page) => page.threads);
  return (
    <>
      <PaneHeader>
        <h1 className="min-w-0 truncate text-sm font-semibold">
          {t("threads")}
        </h1>
      </PaneHeader>
      {!threads && !error && <MessagesSkeleton label={t("threads")} />}
      {threads?.length === 0 && (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <MessageSquareReply />
            </EmptyMedia>
            <EmptyTitle>{t("threadsEmpty")}</EmptyTitle>
            <EmptyDescription>{t("threadsEmptyHint")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {((threads && threads.length > 0) || error) && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <ul className="mx-auto flex w-full max-w-3xl flex-col gap-1 px-2 py-4 sm:px-4">
            {threads?.map((thread) => (
              <li key={thread.root.id}>
                <ThreadRow thread={thread} />
              </li>
            ))}
          </ul>
          {error ? (
            <div
              role="alert"
              className="flex flex-col items-center gap-3 p-4 text-sm text-muted-foreground"
            >
              {t("threadsLoadFailed")}
              <Button
                variant="outline"
                size="sm"
                onClick={() => void refetch()}
              >
                {t("retry")}
              </Button>
            </div>
          ) : (
            hasNextPage && (
              <div className="flex justify-center pb-4">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    if (!isFetching) void fetchNextPage();
                  }}
                >
                  {isFetching && <Spinner aria-hidden />}
                  {t("loadMore")}
                </Button>
              </div>
            )
          )}
        </div>
      )}
    </>
  );
}

function ThreadRow({
  thread: { root, conversationId, unread, lastReplyAt },
}: {
  thread: ChatThreadSummary;
}) {
  const t = useTranslations("chat");
  const tPeople = useTranslations("people");
  const ago = useTimeAgoText();
  const chatHref = useChatHref();
  const nameOf = useConversationName();
  const filesText = useFilesText();
  const conversation = useSuspenseQuery(chatConversationsQuery()).data.find(
    (c) => c.id === conversationId
  );
  const count = root.replies?.count ?? 0;
  const system = systemOf(root);
  const { name: systemName, textOf } = useSystemWords();
  const sentVia = useViaText()(root.via);
  return (
    <Link
      href={chatHref(conversationId, { threadId: root.id })}
      className="flex gap-3 rounded-lg px-2 py-2 outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {root.isSystem ? (
        <SystemAvatar />
      ) : root.author ? (
        <UserAvatar user={root.author} size="md" className="mt-0.5" />
      ) : (
        <span
          aria-hidden
          className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold text-muted-foreground"
        >
          ?
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline gap-2 text-sm">
          <bdi className="truncate font-semibold">
            {root.isSystem
              ? systemName()
              : (root.author?.name ?? tPeople("deletedUser"))}
          </bdi>
          {sentVia && (
            <bdi className="max-w-1/3 shrink-0 truncate text-xs text-muted-foreground">
              {sentVia}
            </bdi>
          )}
          {conversation && (
            <span className="flex min-w-0 flex-1 text-xs text-muted-foreground">
              <bdi className="truncate">{nameOf(conversation)}</bdi>
            </span>
          )}
        </span>
        {root.body === null ? (
          <span className="text-sm text-muted-foreground italic">
            {t("deleted")}
          </span>
        ) : (
          // As wide as its text: in the other direction it stays beside the
          // author, not at the far side.
          <span className="flex text-sm">
            <span dir="auto" className="line-clamp-2 min-w-0 break-words">
              {system
                ? textOf(system)
                : markdownToPlainText(root.body).slice(0, EXCERPT_CHARS) ||
                  filesText(root.files)}
            </span>
          </span>
        )}
        <span className="text-xs text-muted-foreground">
          {t("repliesLast", { count, time: ago(lastReplyAt) })}
        </span>
      </span>
      {unread > 0 && <UnreadReplies {...sumUnread([unread])} />}
    </Link>
  );
}

/** The number of unread replies, as `sumUnread` gives it. */
export function UnreadReplies({
  count,
  isCapped,
}: {
  count: number;
  isCapped: boolean;
}) {
  const t = useTranslations("chat");
  return (
    <Badge className="h-5 min-w-5 shrink-0 px-1.5 tabular-nums">
      <span aria-hidden>{count > 99 ? "99+" : count}</span>
      <span className="sr-only">
        {isCapped
          ? t("unreadRepliesMore", { count: count - 1 })
          : t("unreadReplies", { count })}
      </span>
    </Badge>
  );
}
