import { useInfiniteQuery } from "@tanstack/react-query";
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

/**
 * "Discussed in chat" on an issue: the messages that name it in the channels
 * the user may open, newest first. Absent without any, and while they are not
 * there: the issue never waits for chat.
 */
export function IssueDiscussions({ issueId }: { issueId: string }) {
  const t = useTranslations("chat");
  const { data, hasNextPage, fetchNextPage, isFetchingNextPage } =
    useInfiniteQuery(chatDiscussionsQuery(issueId));
  const discussions = data?.pages.flatMap((page) => page.discussions);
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
  discussion: { messageId, rootId, conversation, author, createdAt, text },
}: {
  discussion: ChatIssueDiscussion;
}) {
  const tPeople = useTranslations("people");
  const nameOf = useConversationName();
  const ago = useTimeAgoText();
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
      </span>
      <span className="flex">
        <span dir="auto" className="line-clamp-2 min-w-0 break-words">
          {text}
        </span>
      </span>
    </Link>
  );
}
