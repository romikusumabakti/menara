import { CatchBoundary } from "@tanstack/react-router";
import { Clock, MessageSquare, User, X } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "use-intl";
import { Markdown } from "@/components/markdown";
import { useTimeAgoText } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { RowContextMenu } from "@/components/ui/row-context-menu";
import { TooltipHint } from "@/components/ui/tooltip";
import { UserAvatar } from "@/components/user/user-avatar";
import { UserName } from "@/components/user/user-name";
import { Link } from "@/i18n/navigation";
import { isTooNested } from "@/lib/chat/nesting";
import type { ChatMessage, ChatPerson, ChatVia } from "@/lib/chat/types";
import { DATE_TIME } from "@/lib/format-date";
import { hasProjects } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { useMe } from "@/web/api/session";
import { useChatHref } from "./chat-search-context";
import { MessageActionsContext, useStable } from "./message-actions";
import { MessageCards } from "./message-cards";
import { MessageEditor } from "./message-editor";
import { MessageFiles, UnsentFiles } from "./message-files";
import { MessageMenu, useAfterMenu } from "./message-menu";
import { MessageReactions } from "./message-reactions";
import {
  SystemAvatar,
  SystemBody,
  systemOf,
  useSystemWords,
} from "./system-message";
import type { SendFailure } from "./use-send-message";
import { useStartDirect } from "./use-start-direct";
import { useViaText } from "./use-via-text";

const TIME = {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
} as const;

/**
 * One message: its author and time when it starts a group, else the text
 * alone under the one before; then its cards, its files, its reactions and
 * the way into its thread.
 * Right-click and the ⋯ button open its menu. Memoized: a new message must not
 * render the markdown of all the others again.
 */
export const MessageItem = React.memo(function MessageItem({
  message,
  startsGroup,
  highlighted = false,
  isEditing = false,
}: {
  message: ChatMessage;
  /** Shows the author; false right after another message of the same one. */
  startsGroup: boolean;
  /** Marked as the one a link pointed at. */
  highlighted?: boolean;
  /** The editor is in place of the text. */
  isEditing?: boolean;
}) {
  const { openThread, closeEditor, editPane } = React.use(
    MessageActionsContext
  );
  const [isPicking, setIsPicking] = React.useState(false);
  const after = useAfterMenu();
  const menuButton = React.useRef<HTMLButtonElement>(null);
  return (
    <MessageFrame
      id={message.id}
      author={message.author}
      isSystem={message.isSystem}
      via={message.via}
      startsGroup={startsGroup}
      highlighted={highlighted}
      time={<MessageTime at={message.createdAt} />}
      onMenuOpenChangeComplete={after.onOpenChangeComplete}
      menu={
        <MessageMenu
          ref={menuButton}
          message={message}
          after={after}
          isEditing={isEditing}
          onReact={() => setIsPicking(true)}
        />
      }
    >
      {isEditing ? (
        <MessageEditor
          message={message}
          pane={editPane}
          onClose={() => closeEditor(message.id)}
        />
      ) : (
        <MessageBody message={message} />
      )}
      {!message.deleted && <MessageCards cards={message.cards} />}
      {!message.deleted && <MessageFiles files={message.files} />}
      {!message.deleted && (
        <MessageReactions
          message={message}
          isPicking={isPicking}
          onPicking={setIsPicking}
          menuButton={menuButton}
        />
      )}
      {message.replies && openThread && (
        <ReplyCount message={message} replies={message.replies} />
      )}
    </MessageFrame>
  );
});

/**
 * A message on its way or not sent. One that waits for its files can be
 * canceled. A failed one offers to send it again when that can help, else to
 * take its text back into the box.
 */
export function PendingItem({
  nonce,
  body,
  author,
  startsGroup,
  failure,
  onRetry,
  onDiscard,
  onCancel,
  onFocusLost,
  onEdit,
}: {
  nonce: string;
  body: string;
  author: ChatPerson | null;
  startsGroup: boolean;
  /** Null while it is being sent. */
  failure: SendFailure | null;
  onRetry: () => void;
  onDiscard: () => void;
  /** While it can still be stopped. */
  onCancel?: () => void;
  /** That button goes by itself once the message is sent. */
  onFocusLost: () => void;
  /** Missing where there is no box to take it back into. */
  onEdit?: () => void;
}) {
  const t = useTranslations("chat");
  return (
    <MessageFrame
      author={author}
      startsGroup={startsGroup}
      time={
        !failure && (
          // As high as the time that takes its place.
          <span title={t("sending")} className="text-xs text-muted-foreground">
            <Clock aria-hidden className="inline size-3" />
            <span className="sr-only">{t("sending")}</span>
          </span>
        )
      }
      // Beside it, so that the message is as high while it can be canceled.
      menu={
        onCancel && (
          <CancelButton onClick={onCancel} onFocusLost={onFocusLost} />
        )
      }
      footer={
        failure && (
          // Stays in view under a text taller than the screen.
          <div className="sticky bottom-0 flex flex-wrap items-center gap-x-3 gap-y-1 bg-background py-1">
            <p role="alert" className="text-xs text-destructive">
              {failure.code === "chatFileInvalid"
                ? t("filesExpired")
                : (failure.message ?? t("sendFailed"))}
            </p>
            <div className="flex gap-1">
              {failure.canRetry ? (
                <Button variant="outline" size="xs" onClick={onRetry}>
                  {t("retry")}
                </Button>
              ) : (
                onEdit && (
                  <Button variant="outline" size="xs" onClick={onEdit}>
                    {t("editUnsent")}
                  </Button>
                )
              )}
              <Button variant="ghost" size="xs" onClick={onDiscard}>
                {t("discard")}
              </Button>
            </div>
          </div>
        )
      }
    >
      {body && <MessageText body={body} className="text-muted-foreground" />}
      <UnsentFiles nonce={nonce} />
    </MessageFrame>
  );
}

function CancelButton({
  onClick,
  onFocusLost,
}: {
  onClick: () => void;
  onFocusLost: () => void;
}) {
  const t = useTranslations("common");
  const button = React.useRef<HTMLButtonElement>(null);
  const lost = useStable(onFocusLost);
  React.useLayoutEffect(() => {
    const element = button.current;
    return () => {
      // Once it is gone, and the focus with it.
      if (document.activeElement === element) queueMicrotask(lost);
    };
  }, [lost]);
  return (
    <TooltipHint label={t("cancel")}>
      <Button
        ref={button}
        variant="ghost"
        size="icon-xs"
        aria-label={t("cancel")}
        className="-my-0.5 shrink-0 text-muted-foreground"
        onClick={onClick}
      >
        <X />
      </Button>
    </TooltipHint>
  );
}

function MessageFrame({
  id,
  author,
  isSystem = false,
  via,
  startsGroup,
  time,
  highlighted = false,
  menu,
  onMenuOpenChangeComplete,
  footer,
  children,
}: {
  /** Of a stored message: what takes the focus back (message-list). */
  id?: string;
  author: ChatPerson | null;
  /** By Menara itself, which has no `author`. */
  isSystem?: boolean;
  via?: ChatVia | null;
  startsGroup: boolean;
  time: React.ReactNode;
  highlighted?: boolean;
  menu?: React.ReactNode;
  onMenuOpenChangeComplete?: (open: boolean) => void;
  /** Under the text, and no part of it for holding the reading place. */
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  const t = useTranslations("people");
  const { name: systemName } = useSystemWords();
  const sentVia = useViaText()(via);
  return (
    <RowContextMenu
      onOpenChangeComplete={onMenuOpenChangeComplete}
      render={
        <article
          tabIndex={id ? -1 : undefined}
          data-message={id}
          data-highlighted={highlighted ? "" : undefined}
          className={cn(
            "group/message flex gap-3 rounded-lg px-2 py-0.5 outline-none transition-colors duration-500 hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset data-highlighted:bg-primary/10 data-popup-open:bg-muted/50",
            startsGroup && "mt-3"
          )}
        />
      }
    >
      <div className="flex w-10 shrink-0 justify-center">
        {startsGroup ? (
          isSystem ? (
            <SystemAvatar />
          ) : author ? (
            <AuthorAvatar author={author} hasMenu={id !== undefined} />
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
            {isSystem ? (
              <bdi className="min-w-0 truncate text-sm font-semibold">
                {systemName()}
              </bdi>
            ) : (
              <AuthorName author={author} />
            )}
            {time}
            {sentVia && (
              <bdi
                title={sentVia}
                className="min-w-0 truncate text-xs text-muted-foreground"
              >
                {sentVia}
              </bdi>
            )}
          </div>
        ) : (
          <span className="sr-only">
            {isSystem ? systemName() : (author?.name ?? t("deletedUser"))}
            {sentVia && ` ${sentVia}`}
          </span>
        )}
        <div data-chat-text className="flex min-w-0 flex-col gap-1">
          {children}
        </div>
        {footer}
      </div>
      {menu ?? (
        // The room of its button, or the text wraps anew once it is stored.
        <span aria-hidden className="w-6 shrink-0" />
      )}
    </RowContextMenu>
  );
}

/**
 * The author's picture, in a stored message with a menu: write to them, or
 * see their profile, except for staff. Plain where the menu would be empty.
 * In the conversation with them alone one is writing to them already.
 */
function AuthorAvatar({
  author,
  hasMenu,
}: {
  author: ChatPerson;
  hasMenu: boolean;
}) {
  const t = useTranslations("chat");
  const tPeople = useTranslations("people");
  const me = useMe();
  const after = useAfterMenu();
  const { directWith } = React.use(MessageActionsContext);
  const { start, isPending } = useStartDirect({
    onError: (words) => toast.error(words),
  });
  const canMessage =
    author.id !== me?.user.id &&
    author.id !== directWith &&
    !(me?.session.impersonated ?? false);
  const hasProfile = hasProjects(me?.orgRole);
  if (!(hasMenu && (canMessage || hasProfile))) {
    return <UserAvatar user={author} size="md" className="mt-0.5" />;
  }
  return (
    <DropdownMenu onOpenChangeComplete={after.onOpenChangeComplete}>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={t("personActions", { name: author.name })}
            className="mt-0.5 size-8 rounded-full outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          />
        }
      >
        <UserAvatar user={author} size="md" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-40">
        {canMessage && (
          <DropdownMenuItem
            disabled={isPending}
            // Once the menu has given the focus back: the conversation's box
            // takes it from there.
            onClick={after.run(() => start([author.id]))}
          >
            <MessageSquare />
            {t("messagePerson")}
          </DropdownMenuItem>
        )}
        {hasProfile && (
          <DropdownMenuItem render={<Link href={`/people/${author.id}`} />}>
            <User />
            {tPeople("viewProfile")}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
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

/**
 * What somebody wrote; as it is when it is nested too deep to be shown well,
 * or the renderer gives up on it. React logs that error, without the text.
 */
function MessageText({
  body,
  className,
}: {
  body: string;
  className?: string;
}) {
  const plain = (
    <p
      dir="auto"
      className={cn("text-sm wrap-anywhere whitespace-pre-wrap", className)}
    >
      {body}
    </p>
  );
  if (isTooNested(body)) return plain;
  return (
    <CatchBoundary getResetKey={() => body} errorComponent={() => plain}>
      <Markdown
        content={body}
        mode="static"
        lineBreaks
        className={cn("text-sm", className)}
      />
    </CatchBoundary>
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
  const system = systemOf(message);
  if (system) return <SystemBody system={system} />;
  return (
    <>
      {message.body && <MessageText body={message.body} />}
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

/** Opens the thread: who replied last, how many replies and when. */
function ReplyCount({
  message: { id, conversationId },
  replies: { count, lastAt, authors },
}: {
  message: ChatMessage;
  replies: NonNullable<ChatMessage["replies"]>;
}) {
  const t = useTranslations("chat");
  const ago = useTimeAgoText();
  const chatHref = useChatHref();
  return (
    <Button
      variant="link"
      size="xs"
      nativeButton={false}
      className="-ms-1 mb-0.5 max-w-full justify-start self-start px-1"
      render={<Link href={chatHref(conversationId, { threadId: id })} />}
    >
      {authors.length > 0 && (
        <span aria-hidden className="flex -space-x-1">
          {authors.map((author) => (
            <UserAvatar
              key={author.id}
              user={author}
              size="xs"
              className="ring-2 ring-background"
            />
          ))}
        </span>
      )}
      <span className="truncate">
        {lastAt
          ? t("repliesLast", { count, time: ago(lastAt) })
          : t("replies", { count })}
      </span>
    </Button>
  );
}
