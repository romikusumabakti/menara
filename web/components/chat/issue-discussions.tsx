import { useInfiniteQuery } from "@tanstack/react-query";
import * as React from "react";
import { useTranslations } from "use-intl";
import { useTimeAgoText } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { UserAvatar } from "@/components/user/user-avatar";
import { Link } from "@/i18n/navigation";
import type { ChatIssueDiscussion } from "@/lib/chat/types";
import { chatHref } from "@/lib/nav-path";
import { chatDiscussionsQuery } from "@/web/api/chat";
import { useConversationName } from "./conversation-names";
import { useViaText } from "./use-via-text";

/**
 * "Discussed in chat" on an issue: the messages that name it in the channels
 * the user may open, newest first. Absent without any, and when they cannot be
 * read. The issue's loader has read them, or failed to, before this is drawn;
 * drawing it asks for nothing, which would change it late.
 */
export function IssueDiscussions({
  issueId,
  hold = false,
}: {
  issueId: string;
  /** Shows no change for now: a comment below is being scrolled to. */
  hold?: boolean;
}) {
  const t = useTranslations("chat");
  const { data, hasNextPage, fetchNextPage, isFetchingNextPage } =
    useInfiniteQuery({
      ...chatDiscussionsQuery(issueId),
      refetchOnMount: false,
      retryOnMount: false,
    });
  const [shown, setShown] = React.useState(data);
  if (!hold && shown !== data) setShown(data);
  const discussions = shown?.pages.flatMap((page) => page.discussions);
  if (!discussions?.length) return null;
  return (
    <section
      aria-labelledby="issue-discussions"
      className="flex flex-col items-start gap-2"
    >
      <h2 id="issue-discussions" className="text-sm font-medium">
        {t("discussedInChat")}
      </h2>
      <ul className="flex w-full flex-col gap-1">
        {discussions.map((discussion) => (
          <li key={discussion.messageId}>
            <Discussion discussion={discussion} />
          </li>
        ))}
      </ul>
      {hasNextPage && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            if (!isFetchingNextPage) void fetchNextPage();
          }}
        >
          {isFetchingNextPage && <Spinner aria-hidden />}
          {t("loadMore")}
        </Button>
      )}
    </section>
  );
}

function Discussion({
  discussion: { messageId, rootId, conversation, author, via, createdAt, text },
}: {
  discussion: ChatIssueDiscussion;
}) {
  const tPeople = useTranslations("people");
  const nameOf = useConversationName();
  const ago = useTimeAgoText();
  const sentVia = useViaText()(via);
  return (
    <Link
      href={chatHref(conversation.id, { threadId: rootId, messageId })}
      className="flex flex-col gap-0.5 rounded-md border p-2 text-sm outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <span className="flex min-w-0 items-center gap-2">
        {author && <UserAvatar user={author} size="xs" />}
        <bdi className="min-w-0 truncate font-medium">
          {author?.name ?? tPeople("deletedUser")}
        </bdi>
        <span className="flex min-w-0 flex-1 text-xs text-muted-foreground">
          <bdi className="truncate">
            {nameOf({ ...conversation, people: [], deletedCount: 0 })}
          </bdi>
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {ago(createdAt)}
        </span>
        {sentVia && (
          <bdi
            title={sentVia}
            className="max-w-1/3 shrink-0 truncate text-xs text-muted-foreground"
          >
            {sentVia}
          </bdi>
        )}
      </span>
      <span className="flex">
        <span dir="auto" className="line-clamp-2 min-w-0 break-words">
          {text}
        </span>
      </span>
    </Link>
  );
}
