import { ArrowDown } from "lucide-react";
import * as React from "react";
import { useFormatter, useNow, useTranslations } from "use-intl";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import type { ChatMessage, ChatPerson, ChatVia } from "@/lib/chat/types";
import { markdownToPlainText } from "@/lib/knowledge-text";
import { cn } from "@/lib/utils";
import { useMe } from "@/web/api/session";
import { useFilesText } from "./message-files";
import { MessageItem, PendingItem } from "./message-item";
import { systemOf, useSystemWords } from "./system-message";
import type { ChatWindow } from "./use-chat-window";
import { useMessageScroll } from "./use-message-scroll";
import type { PendingMessage } from "./use-send-message";
import { useViaText } from "./use-via-text";

/** Messages of one author this close together share one name and avatar. */
const GROUP_MS = 5 * 60_000;
/** How long the message a link pointed at stays marked. */
const HIGHLIGHT_MS = 2500;
/** What a return to the tab brings within this time was missed. */
const RETURN_MS = 10_000;
const ANNOUNCED_CHARS = 200;

/** Where a list opens: at the first unread one, the end, or a message. */
export type OpenAt = "unread" | "end" | { messageId: string };

export type MessageListHandle = {
  /** To the newest message, and stays there while more arrive. */
  toEnd: () => void;
  /** Brings a message to the middle, unless all of it is on screen. */
  reveal: (messageId: string) => void;
  /** Focuses a message; false when none of it is on screen. */
  focusMessage: (messageId: string) => boolean;
};

type Unsent = {
  pending: readonly PendingMessage[];
  retry: (nonce: string) => void;
  discard: (nonce: string) => void;
  /** Stops one that waits for its files. */
  cancel: (message: PendingMessage) => void;
  /** Takes the focus of a button that went away. */
  onFocusLost: () => void;
  /** Takes the text back into the box, if there is one. */
  edit?: (message: PendingMessage) => void;
};

type ListProps = {
  /** The scroll area's accessible name. */
  label: string;
  window: ChatWindow;
  /** Of a thread: the message above its replies. */
  root?: ChatMessage;
  /** The message with the editor in it. */
  editingId?: string | null;
  /**
   * How far it was read before, for the "New" line; null when nothing is
   * unread. Compared by order, it may be no message.
   */
  lastReadId: string | null;
  openAt: OpenAt;
  unsent: Unsent;
  /** Shown instead of the messages when there are none. */
  empty?: React.ReactNode;
  /** Above the very first message. */
  intro?: React.ReactNode;
  /** The newest message on screen while the tab is visible. */
  onRead: (messageId: string) => void;
  /** Opens the end; asked for only while newer messages are not loaded. */
  onToEnd: () => void;
  ref?: React.Ref<MessageListHandle>;
};

type Row = {
  message: ChatMessage;
  startsDay: boolean;
  startsGroup: boolean;
  isFirstUnread: boolean;
};

/**
 * The messages of a channel or thread in their own scroll area. It is mounted
 * once per opening (its `key`): where it opens and the "New" line are taken
 * then. Pages load toward the edges, and what is being read stays in place
 * (use-message-scroll).
 */
export function MessageList(props: ListProps) {
  const { unsent, window: loaded, label } = props;
  const { messages, isPending, error, retry } = loaded;
  // Nothing loaded is not the same as nothing written.
  const hasFailed = error !== null && messages.length === 0;
  if (!(hasFailed || isPending)) return <LoadedList {...props} />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {hasFailed ? (
        <LoadError onRetry={retry} />
      ) : (
        <MessagesSkeleton label={label} />
      )}
      <PendingBelow {...unsent} />
    </div>
  );
}

function LoadedList({
  label,
  window: loaded,
  root,
  editingId,
  lastReadId,
  openAt,
  unsent,
  empty,
  intro,
  onRead,
  onToEnd,
  ref,
}: ListProps) {
  const t = useTranslations("chat");
  const format = useFormatter();
  const me = useMe()?.user;
  const { messages, hasOlder, hasNewer, error } = loaded;
  const lastId = messages.at(-1)?.id ?? null;

  // The router puts scrolled elements back by this name: a new one for every
  // opening keeps another conversation's position off this one.
  const [scrollId] = React.useState(() => `chat-${crypto.randomUUID()}`);
  const isAfter = (id: string) => (message: ChatMessage) =>
    message.id > id && message.author?.id !== me?.id;
  const [readId, setReadId] = React.useState(lastReadId);
  // With all of it loaded and nothing unread there is no line: what comes
  // from here on is not what was missed.
  const isAllRead =
    readId !== null && !hasNewer && !messages.some(isAfter(readId));
  const [isSettled, setIsSettled] = React.useState(false);
  if (!isSettled && !hasNewer) {
    setIsSettled(true);
    if (isAllRead) setReadId(null);
  }
  // At the end as far as the person knows, and what they had seen there.
  const [atEnd, setAtEnd] = React.useState(true);
  const [seenId, setSeenId] = React.useState(lastId);
  const [pastNewest, setPastNewest] = React.useState(true);
  // What a page brings was there all along: only what comes after is new.
  const [known, setKnown] = React.useState({ lastId, hasNewer });
  if (known.lastId !== lastId || known.hasNewer !== hasNewer) {
    setKnown({ lastId, hasNewer });
    if (known.hasNewer || hasNewer) setSeenId(lastId);
  }

  /** Set until the list is at the line that was just drawn. */
  const toUnread = React.useRef(false);
  const { viewportRef, contentRef, toEnd, toMessage, hold, tell } =
    useMessageScroll({
      atNewest: !hasNewer,
      // Before the first paint, or once it has a height: on a narrow page
      // another pane may be in front.
      open: () => {
        if (typeof openAt === "object") {
          // Deleted since: where it was.
          const near = messages.find(({ id }) => id >= openAt.messageId);
          const row = near && rowOf(near.id);
          return row ? void toMessage(row, "center") : toEnd();
        }
        const row = openAt === "unread" && unreadRow();
        return row ? void toMessage(row, "start") : toEnd();
      },
      onView: ({ atEnd: isAtEnd, nearStart, nearEnd, newestId, ...view }) => {
        setAtEnd(isAtEnd);
        setPastNewest(view.pastNewest);
        if (isAtEnd) setSeenId(lastId);
        // After a failure it is the person who tries again.
        if (nearStart && hasOlder && !error) void loaded.loadOlder();
        if (nearEnd && hasNewer && !error) void loaded.loadNewer();
        // About to go to what was missed: not what will be on screen.
        if (toUnread.current) return;
        if (newestId && document.visibilityState === "visible") {
          onRead(newestId);
        }
      },
    });

  const rows = React.useMemo(() => {
    const isUnread = ({ id, author }: ChatMessage) =>
      readId !== null && id > readId && author?.id !== me?.id;
    // Right above the first reply once no others are missing in between.
    const above = hasOlder ? undefined : root;
    const day = (message: ChatMessage) => dayOf(format, message.createdAt);
    const firstUnread = messages.findIndex(isUnread);
    return messages.map((message, index): Row => {
      const before = messages[index - 1] ?? above;
      // With more above it is not known to be the first of its day.
      const startsDay = before ? day(before) !== day(message) : !hasOlder;
      const isFirstUnread = index === firstUnread && (index > 0 || !hasOlder);
      return {
        message,
        startsDay,
        isFirstUnread,
        startsGroup:
          startsDay ||
          isFirstUnread ||
          before === above ||
          !continues(before, message),
      };
    });
  }, [messages, root, hasOlder, readId, me?.id, format]);

  React.useImperativeHandle(ref, () => {
    const find = (id: string) => {
      const message = contentRef.current?.querySelector<HTMLElement>(
        `[data-message="${id}"]`
      );
      const viewport = viewportRef.current;
      if (!(message && viewport)) return null;
      const { top, bottom } = message.getBoundingClientRect();
      const screen = viewport.getBoundingClientRect();
      return {
        message,
        isShown: bottom > screen.top && top < screen.bottom,
        isWhole: top >= screen.top && bottom <= screen.bottom,
      };
    };
    return {
      toEnd,
      reveal(id) {
        const found = find(id);
        if (found && !found.isWhole) toMessage(found.message, "center");
      },
      focusMessage(id) {
        const found = find(id);
        if (!found?.isShown) return false;
        found.message.focus({ preventScroll: true });
        return document.activeElement === found.message;
      },
    };
  }, [toEnd, toMessage, contentRef, viewportRef]);

  const rowOf = (id: string) =>
    contentRef.current?.querySelector(`[data-message-id="${id}"]`);
  const unreadRow = () =>
    contentRef.current?.querySelector("[data-first-unread]");

  // What came while the tab was hidden is new to the reader, also at the end:
  // it gets the line, and the list stops there instead of running past it.
  const awayId = React.useRef<string | null>(null);
  const showMissed = React.useEffectEvent(() => {
    const away = awayId.current;
    if (!away || document.visibilityState === "hidden") return;
    if (messages.some(isAfter(away))) {
      awayId.current = null;
      // The same line as before moves nothing.
      toUnread.current = away !== readId;
      setReadId(away);
    }
  });
  const leave = React.useEffectEvent(() => {
    if (!atEnd) return;
    awayId.current ??= lastId;
    hold(true);
  });
  React.useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onVisibility = () => {
      clearTimeout(timer);
      if (document.visibilityState === "hidden") return leave();
      timer = setTimeout(() => {
        awayId.current = null;
        hold(false);
      }, RETURN_MS);
      showMissed();
      // Seen now, if it was not before.
      tell();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [hold, tell]);
  // A connection that was down with the tab visible misses messages too. Up
  // to one request's worth they come in at the end like any other; with more
  // than that the list stops, so they get the line as well.
  const lastRead = React.useRef<string | null>(null);
  React.useLayoutEffect(() => {
    if (hasNewer) awayId.current ??= lastRead.current;
    lastRead.current = hasNewer || !pastNewest ? null : lastId;
    showMissed();
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: the line moved
  React.useLayoutEffect(() => {
    if (!toUnread.current) return;
    toUnread.current = false;
    const row = unreadRow();
    if (row) toMessage(row, "start");
    else hold(false);
  }, [readId]);

  const below =
    atEnd || hasNewer || seenId === null
      ? 0
      : messages.filter(isAfter(seenId)).length;

  const highlightedId = useHighlight(
    typeof openAt === "object" ? openAt.messageId : null
  );
  // Below what is not loaded they are no part of the list.
  const pending = hasNewer ? [] : unsent.pending;
  const isEmpty = !root && messages.length === 0 && pending.length === 0;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={viewportRef}
          role="region"
          aria-label={label}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: scrolls by keyboard
          tabIndex={0}
          data-scroll-restoration-id={scrollId}
          // useMessageScroll holds the place. What the browser would correct
          // looks like the reader scrolling to it.
          className="[overflow-anchor:none] scrollbar-thin scrollbar-gutter-stable min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
        >
          <ol
            ref={contentRef}
            data-messages
            className={cn(
              "mx-auto flex min-h-full w-full max-w-3xl flex-col px-2 pb-4 sm:px-4",
              // A short thread reads on from its first message.
              !root && "justify-end"
            )}
          >
            {isEmpty && <li className="flex flex-1">{empty}</li>}
            {intro && !isEmpty && !hasOlder && (
              <li className="px-2 pt-4 text-center text-xs text-balance text-muted-foreground">
                {intro}
              </li>
            )}
            {root && !hasOlder && (
              <li>
                <DayLine at={root.createdAt} />
                <MessageItem
                  message={root}
                  startsGroup
                  highlighted={root.id === highlightedId}
                  isEditing={root.id === editingId}
                />
                {root.replies && (
                  <Line className="text-muted-foreground before:hidden after:bg-border">
                    {t("replies", { count: root.replies.count })}
                  </Line>
                )}
              </li>
            )}
            {rows.map(({ message, startsDay, startsGroup, isFirstUnread }) => (
              <li
                key={message.id}
                data-message-id={message.id}
                data-first-unread={isFirstUnread ? "" : undefined}
              >
                {startsDay && <DayLine at={message.createdAt} />}
                {isFirstUnread && (
                  <Line className="text-primary before:bg-primary/50 after:bg-primary/50">
                    {t("new")}
                  </Line>
                )}
                <MessageItem
                  message={message}
                  startsGroup={startsGroup}
                  highlighted={message.id === highlightedId}
                  isEditing={message.id === editingId}
                />
              </li>
            ))}
            <PendingRows
              {...unsent}
              pending={pending}
              after={messages.at(-1)}
            />
          </ol>
        </div>
        {/* Over the messages, so that it moves nothing. */}
        {loaded.isLoadingOlder && <EdgeSpinner className="top-2" />}
        {(!atEnd || hasNewer) && (
          <Button
            variant="secondary"
            size="sm"
            className="absolute inset-s-1/2 bottom-4 -translate-x-1/2 rounded-full border-border bg-background shadow-sm hover:bg-muted rtl:translate-x-1/2"
            onClick={hasNewer ? onToEnd : toEnd}
          >
            {loaded.isLoadingNewer ? <Spinner aria-hidden /> : <ArrowDown />}
            {below > 0 ? t("newBelow", { count: below }) : t("toEnd")}
          </Button>
        )}
      </div>
      {error ? (
        <div className="mx-auto w-full max-w-3xl px-4 pb-3 sm:px-6">
          <Alert variant="destructive">
            <AlertDescription className="flex items-center justify-between gap-2">
              {t("loadFailed")}
              <Button variant="outline" size="xs" onClick={loaded.retry}>
                {t("retry")}
              </Button>
            </AlertDescription>
          </Alert>
        </div>
      ) : null}
      {hasNewer && (
        <PendingBelow
          {...unsent}
          // One on its way shows at the end, where sending goes.
          pending={unsent.pending.filter(({ state }) => state === "failed")}
          retry={(nonce) => {
            unsent.retry(nonce);
            onToEnd();
          }}
        />
      )}
      <Arrivals messages={messages} hasNewer={hasNewer} />
    </div>
  );
}

/** What is on its way or was not sent, as rows of the user. */
function PendingRows({
  pending,
  after,
  retry,
  discard,
  cancel,
  onFocusLost,
  edit,
}: Unsent & {
  /** The message above the first one. */
  after: ChatMessage | undefined;
}) {
  const me = useMe()?.user;
  const author: ChatPerson | null = me
    ? { id: me.id, name: me.name, image: me.image ?? null, status: null }
    : null;
  const continuesLast = continues(after, {
    author,
    createdAt: new Date().toISOString(),
    via: null,
  });
  return pending.map((message, index) => (
    <li key={message.nonce}>
      <PendingItem
        nonce={message.nonce}
        body={message.body}
        author={author}
        startsGroup={index === 0 && !continuesLast}
        failure={message.failure}
        onRetry={() => retry(message.nonce)}
        onDiscard={() => discard(message.nonce)}
        onCancel={
          message.state === "waiting" ? () => cancel(message) : undefined
        }
        onFocusLost={onFocusLost}
        onEdit={edit && (() => edit(message))}
      />
    </li>
  ));
}

/**
 * The same outside the list, while its end is not loaded: in the list, pages
 * would go in above them, and one that fills the screen would be all there is
 * to see. The list keeps at least half of the height.
 */
function PendingBelow(props: Unsent) {
  if (props.pending.length === 0) return null;
  return (
    <div className="max-h-1/2 shrink-0 overflow-y-auto border-t">
      <ol className="mx-auto w-full max-w-3xl px-2 pb-2 sm:px-4">
        <PendingRows {...props} after={undefined} />
      </ol>
    </div>
  );
}

type Formatter = ReturnType<typeof useFormatter>;

/** The day in the reader's zone; only compared, never shown. */
const dayOf = (format: Formatter, at: string | Date) =>
  format.dateTime(new Date(at), {
    year: "numeric",
    month: "numeric",
    day: "numeric",
  });

function continues(
  before: ChatMessage | undefined,
  message: Pick<ChatMessage, "author" | "createdAt" | "via">
) {
  return (
    before !== undefined &&
    before.author !== null &&
    before.author.id === message.author?.id &&
    agentOf(before.via) === agentOf(message.via) &&
    Date.parse(message.createdAt) - Date.parse(before.createdAt) < GROUP_MS
  );
}

/** The same for two messages sent through the same agent, or none. */
const agentOf = (via: ChatVia | null | undefined) =>
  via?.channel === "mcp" ? `mcp ${via.client}` : via?.channel;

function useHighlight(messageId: string | null): string | null {
  const [id, setId] = React.useState(messageId);
  React.useEffect(() => {
    const timer = setTimeout(() => setId(null), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, []);
  return id;
}

/**
 * Tells screen readers what came in, one message with its text, several as a
 * number. Not a live list: loading older pages would be read out too.
 */
function Arrivals({
  messages,
  hasNewer,
}: Pick<ChatWindow, "messages" | "hasNewer">) {
  const t = useTranslations("chat");
  const tPeople = useTranslations("people");
  const filesText = React.useEffectEvent(useFilesText());
  const words = useSystemWords();
  const systemName = React.useEffectEvent(words.name);
  const systemText = React.useEffectEvent(words.textOf);
  const viaText = React.useEffectEvent(useViaText());
  const myId = useMe()?.user.id;
  const [said, setSaid] = React.useState({ count: 0, text: "" });
  const known = React.useRef({ id: messages.at(-1)?.id ?? "", hasNewer });
  React.useEffect(() => {
    const before = known.current;
    known.current = { id: messages.at(-1)?.id ?? before.id, hasNewer };
    // Those of a page that was loaded were there all along.
    if (before.hasNewer || hasNewer) return;
    // One's own are known, except for what an agent sent.
    const came = messages.filter(
      ({ id, author, via }) => id > before.id && (author?.id !== myId || via)
    );
    const [first] = came;
    if (!first) return;
    const [only = "", files] = [
      markdownToPlainText(first.body ?? "").slice(0, ANNOUNCED_CHARS),
      filesText(first.files),
    ].filter(Boolean);
    const system = systemOf(first);
    const name = first.isSystem
      ? systemName()
      : (first.author?.name ?? tPeople("deletedUser"));
    const text =
      came.length > 1
        ? t("arrivedMany", { count: came.length })
        : t("arrived", {
            name: [name, viaText(first.via)].filter(Boolean).join(" "),
            text: system
              ? systemText(system)
              : files
                ? t("textAndFiles", { text: only, files })
                : only,
          });
    setSaid(({ count }) => ({ count: count + 1, text }));
  }, [messages, hasNewer, myId, t, tPeople]);
  return (
    <div aria-live="polite" className="sr-only">
      {/* New each time: the same words again are read again. */}
      <span key={said.count}>{said.text}</span>
    </div>
  );
}

function Line({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex items-center gap-3 pt-4 text-xs font-medium before:h-px before:flex-1 after:h-px after:flex-1",
        className
      )}
    >
      {children}
    </div>
  );
}

function DayLine({ at }: { at: string }) {
  const t = useTranslations("chat");
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const day = dayOf(format, at);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return (
    <Line className="text-muted-foreground before:bg-border after:bg-border">
      <time dateTime={at}>
        {day === dayOf(format, now)
          ? t("today")
          : day === dayOf(format, yesterday)
            ? t("yesterday")
            : format.dateTime(new Date(at), { dateStyle: "full" })}
      </time>
    </Line>
  );
}

function EdgeSpinner({ className }: { className: string }) {
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 flex justify-center",
        className
      )}
    >
      <span className="rounded-full border bg-background p-1.5 shadow-sm">
        <Spinner />
      </span>
    </div>
  );
}

export function LoadError({ onRetry }: { onRetry: () => void }) {
  const t = useTranslations("chat");
  return (
    <div
      role="alert"
      className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center text-sm text-muted-foreground"
    >
      {t("loadFailed")}
      <Button variant="outline" size="sm" onClick={onRetry}>
        {t("retry")}
      </Button>
    </div>
  );
}

export function MessagesSkeleton({ label }: { label?: string }) {
  return (
    <div
      role="status"
      aria-label={label}
      data-slot="messages-skeleton"
      className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col justify-end gap-5 overflow-hidden px-4 pb-4 sm:px-6"
    >
      {["w-2/3", "w-1/2", "w-3/4", "w-2/5", "w-3/5"].map((width) => (
        <div key={width} className="flex gap-3">
          <Skeleton className="size-8 shrink-0 rounded-full" />
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-4 w-32" />
            <Skeleton className={cn("h-4", width)} />
          </div>
        </div>
      ))}
    </div>
  );
}
