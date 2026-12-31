import { Clock } from "lucide-react";
import * as React from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Markdown } from "@/components/markdown";
import { useRelativeTimeText } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import { UserAvatar } from "@/components/user/user-avatar";
import { UserName } from "@/components/user/user-name";
import type { ChatMessage, ChatPerson } from "@/lib/chat/types";
import { DATE_TIME } from "@/lib/format-date";
import { hasProjects } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { useMe } from "@/web/api/session";
import type { SendFailure } from "./use-send-message";

const TIME = {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
} as const;

/**
 * One message: its author and time when it starts a group, else the text
 * alone under the one before. Memoized: a new message must not render the
 * markdown of all the others again.
 */
export const MessageItem = React.memo(function MessageItem({
  message,
  startsGroup,
  highlighted = false,
}: {
  message: ChatMessage;
  /** Shows the author; false right after another message of the same one. */
  startsGroup: boolean;
  /** Marked as the one a link pointed at. */
  highlighted?: boolean;
}) {
  return (
    <MessageFrame
      author={message.author}
      startsGroup={startsGroup}
      highlighted={highlighted}
      time={<MessageTime at={message.createdAt} />}
    >
      <MessageBody message={message} />
      {message.replies && <ReplyCount replies={message.replies} />}
    </MessageFrame>
  );
});

/**
 * A message on its way or not sent. A failed one offers to send it again
 * when that can help, else to take its text back into the box.
 */
export function PendingItem({
  body,
  author,
  startsGroup,
  failure,
  onRetry,
  onDiscard,
  onEdit,
}: {
  body: string;
  author: ChatPerson | null;
  startsGroup: boolean;
  /** Null while it is being sent. */
  failure: SendFailure | null;
  onRetry: () => void;
  onDiscard: () => void;
  onEdit: () => void;
}) {
  const t = useTranslations("chat");
  return (
    <MessageFrame
      author={author}
      startsGroup={startsGroup}
      time={
        !failure && (
          <span title={t("sending")} className="text-muted-foreground">
            <Clock aria-hidden className="inline size-3" />
            <span className="sr-only">{t("sending")}</span>
          </span>
        )
      }
    >
      <Markdown
        content={body}
        mode="static"
        lineBreaks
        className="text-sm text-muted-foreground"
      />
      {failure && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p role="alert" className="text-xs text-destructive">
            {failure.message ?? t("sendFailed")}
          </p>
          <div className="flex gap-1">
            {failure.canRetry ? (
              <Button variant="outline" size="xs" onClick={onRetry}>
                {t("retry")}
              </Button>
            ) : (
              <Button variant="outline" size="xs" onClick={onEdit}>
                {t("editUnsent")}
              </Button>
            )}
            <Button variant="ghost" size="xs" onClick={onDiscard}>
              {t("discard")}
            </Button>
          </div>
        </div>
      )}
    </MessageFrame>
  );
}

function MessageFrame({
  author,
  startsGroup,
  time,
  highlighted = false,
  children,
}: {
  author: ChatPerson | null;
  startsGroup: boolean;
  time: React.ReactNode;
  highlighted?: boolean;
  children: React.ReactNode;
}) {
  const t = useTranslations("people");
  return (
    <article
      data-highlighted={highlighted ? "" : undefined}
      className={cn(
        "group/message flex gap-3 rounded-lg px-2 py-0.5 transition-colors duration-500 hover:bg-muted/50 data-highlighted:bg-primary/10",
        startsGroup && "mt-3"
      )}
    >
      <div className="flex w-10 shrink-0 justify-center">
        {startsGroup ? (
          author ? (
            <UserAvatar user={author} size="md" className="mt-0.5" />
          ) : (
            <span
              aria-hidden
              className="mt-0.5 flex size-8 items-center justify-center rounded-full bg-muted text-xs font-semibold text-muted-foreground"
            >
              ?
            </span>
          )
        ) : (
          <span className="[&>time]:opacity-0 group-hover/message:[&>time]:opacity-100">
            {time}
          </span>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {startsGroup ? (
          <div className="flex min-w-0 items-baseline gap-2">
            <AuthorName author={author} />
            {time}
          </div>
        ) : (
          <span className="sr-only">{author?.name ?? t("deletedUser")}</span>
        )}
        <div data-chat-text className="flex min-w-0 flex-col gap-1">
          {children}
        </div>
      </div>
    </article>
  );
}

/** With the person's card, except for staff: people pages are not theirs. */
function AuthorName({ author }: { author: ChatPerson | null }) {
  const orgRole = useMe()?.orgRole;
  const className = "min-w-0 text-sm font-semibold";
  if (author && !hasProjects(orgRole)) {
    return <bdi className={cn(className, "truncate")}>{author.name}</bdi>;
  }
  return <UserName user={author} className={className} />;
}

function MessageTime({ at }: { at: string }) {
  const format = useFormatter();
  const date = new Date(at);
  return (
    <time
      dateTime={at}
      title={format.dateTime(date, DATE_TIME)}
      className="shrink-0 text-xs text-muted-foreground tabular-nums"
    >
      {format.dateTime(date, TIME)}
    </time>
  );
}

function MessageBody({ message }: { message: ChatMessage }) {
  const t = useTranslations("chat");
  const format = useFormatter();
  if (message.body === null) {
    return (
      <p className="text-sm text-muted-foreground italic">{t("deleted")}</p>
    );
  }
  return (
    <>
      <Markdown
        content={message.body}
        mode="static"
        lineBreaks
        className="text-sm"
      />
      {message.editedAt && (
        <p
          title={format.dateTime(new Date(message.editedAt), DATE_TIME)}
          className="text-xs text-muted-foreground"
        >
          {t("edited")}
        </p>
      )}
    </>
  );
}

function ReplyCount({
  replies: { count, lastAt },
}: {
  replies: NonNullable<ChatMessage["replies"]>;
}) {
  const t = useTranslations("chat");
  const ago = useRelativeTimeText();
  return (
    <p className="text-xs text-muted-foreground">
      {lastAt
        ? t("repliesLast", { count, time: ago(lastAt) })
        : t("replies", { count })}
    </p>
  );
}
