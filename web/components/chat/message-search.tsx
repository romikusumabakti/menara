import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { ChevronDown, Paperclip, Search, X } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import type { PickerTrigger } from "@/components/compact-trigger";
import { type Person, PersonPicker } from "@/components/person-picker";
import { useTimeAgoText } from "@/components/relative-time";
import { SearchSelect } from "@/components/search-select";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import { WORKSPACE_SIDEBAR_PADDING } from "@/components/workspace-layout";
import { Link } from "@/i18n/navigation";
import {
  MAX_SEARCH_LENGTH,
  MAX_SEARCH_WORDS,
  markWords,
  NEWEST_COVERED,
  type SearchWord,
  searchWords,
} from "@/lib/chat/search-words";
import type { ChatPerson, ChatSearchHit } from "@/lib/chat/types";
import type { ChatSearchAddress } from "@/lib/nav-path";
import { liveCardStatus } from "@/lib/user-display";
import { cn } from "@/lib/utils";
import {
  chatCandidatesQuery,
  chatConversationsQuery,
  chatSearchQuery,
} from "@/web/api/chat";
import { useMe } from "@/web/api/session";
import { isReadable, unreadableNow, watchUnreadable } from "./chat-live";
import { useChatHref } from "./chat-search-context";
import { isComposing, refusalText } from "./chat-text";
import { sortConversations, useConversationName } from "./conversation-names";
import { systemOf, useSystemWords } from "./system-message";
import { useViaText } from "./use-via-text";

/** The pause in typing after which it searches. */
const DEBOUNCE_MS = 300;
/** More than may be searched for, which is said, but no endless address. */
const MAX_TYPED = MAX_SEARCH_LENGTH * 5;

/**
 * The search field over the conversations (`children`), which make room for
 * the filters and the results while something is searched for. The page's
 * address holds the search; clearing the field or Escape ends it.
 */
export function MessageSearch({
  search,
  messageId,
  onSearch,
  className,
  children,
}: {
  search: ChatSearchAddress | null;
  /** The message the page was opened at. */
  messageId: string | null;
  onSearch: (search: ChatSearchAddress | null) => void;
  /** Of the part that does not scroll. */
  className?: string;
  children: React.ReactNode;
}) {
  const field = React.useRef<HTMLInputElement>(null);
  const conversations = useSuspenseQuery(chatConversationsQuery()).data;
  // One of somebody else's link, which is not theirs, is as good as none.
  const isTheirs = conversations.some((c) => c.id === search?.conversationId);
  const shown = search && {
    ...search,
    conversationId: isTheirs ? search.conversationId : null,
  };
  const found = useFound(shown);
  const end = () => {
    onSearch(null);
    field.current?.focus();
  };
  return (
    <>
      {/* Not <search>, of which React tells with an error in the tests. */}
      <div
        role="search"
        data-slot="chat-search"
        className={cn(
          WORKSPACE_SIDEBAR_PADDING,
          "flex shrink-0 flex-col gap-2 pb-3",
          className
        )}
      >
        <SearchField
          ref={field}
          q={shown?.q ?? ""}
          isLooking={found.isLooking}
          onChange={(q) =>
            onSearch(
              q ? { conversationId: null, authorId: null, ...shown, q } : null
            )
          }
        />
        {shown && (
          <SearchFilters search={shown} onChange={onSearch} hits={found.hits} />
        )}
        <p role="status" data-slot="search-status" className="sr-only">
          {shown && found.said}
        </p>
      </div>
      {shown ? (
        <SearchResults found={found} messageId={messageId} onEscape={end} />
      ) : (
        children
      )}
    </>
  );
}

const NO_SEARCH = { q: "", conversationId: null, authorId: null };

/** What the search finds, or why it is not asked for, and that in words. */
function useFound(search: ChatSearchAddress | null) {
  const t = useTranslations("chat");
  const tErrors = useTranslations("actionErrors");
  const client = useQueryClient();
  const conversations = useSuspenseQuery(chatConversationsQuery()).data;
  const unreadable = React.useSyncExternalStore(
    React.useCallback(
      (listener: () => void) => watchUnreadable(client, listener),
      [client]
    ),
    () => unreadableNow(client)
  );
  const words = searchWords(search?.q ?? "");
  const isRefused = typeof words === "string";
  const query = useInfiniteQuery({
    ...chatSearchQuery(search ?? NO_SEARCH),
    enabled: !isRefused,
  });
  const { hasNextPage, isFetching, isFetchingNextPage, fetchNextPage } = query;
  // The earlier results stay while the next ones are looked for, but not those
  // from before the field was cleared, as `keepPreviousData` has it.
  const [last, setLast] = React.useState(query.data);
  const current = isRefused ? undefined : query.data;
  if ((isRefused || current) && current !== last) setLast(current);
  const shown = current ?? (isRefused || !query.isPending ? undefined : last);
  const pages = shown?.pages;
  const hits = pages
    ?.flatMap((page) => page.items)
    .filter((hit) => isReadable(hit, unreadable, conversations));
  const refusal = !isRefused
    ? null
    : words === "tooShort"
      ? tErrors("chatSearchTooShort")
      : tErrors("chatSearchTooLong", {
          characters: MAX_SEARCH_LENGTH,
          words: MAX_SEARCH_WORDS,
        });
  const count = hits?.length ?? 0;
  const counted =
    count === 0
      ? t("searchNothing")
      : t(hasNextPage ? "searchFoundMore" : "searchFound", { count });
  const isAnswered = current !== undefined;
  const hasMore = isAnswered && hasNextPage;
  // All that was loaded is gone: what there is comes after it.
  const isGone = hasMore && count === 0;
  const goesOn = isGone && !isFetching && !query.isError;
  React.useEffect(() => {
    if (goesOn) void fetchNextPage();
  }, [goesOn, fetchNextPage]);
  return {
    words: isRefused ? [] : words,
    refusal,
    /** Undefined until something was found or not. */
    hits: isGone ? undefined : hits,
    /** What is shown belongs to this search. */
    answered: isAnswered ? JSON.stringify(search) : null,
    isNewestOnly: pages?.[0]?.newestOnly ?? false,
    said: refusal ?? (isAnswered && !isGone ? counted : ""),
    isLooking: isFetching && !isFetchingNextPage,
    hasMore,
    isLoadingMore: isFetchingNextPage,
    loadMore: () => {
      if (!isFetching) void fetchNextPage();
    },
    /** What went wrong, in words. */
    failure:
      !isRefused && query.isError
        ? (refusalText(query.error) ?? t("searchFailed"))
        : null,
    /** What is shown may not be so any more: reading it again failed. */
    isOutdated: query.isRefetchError,
    retry: () => {
      if (isFetching) return;
      void (query.isFetchNextPageError ? fetchNextPage() : query.refetch());
    },
  };
}

/**
 * What is typed is here at once, and in the address (`q`) after a pause. It
 * goes the other way when the address changes by itself, as on Back.
 */
function SearchField({
  q,
  isLooking,
  onChange,
  ref,
}: {
  q: string;
  isLooking: boolean;
  onChange: (q: string) => void;
  ref: React.RefObject<HTMLInputElement | null>;
}) {
  const t = useTranslations("chat");
  const [text, setText] = React.useState(q);
  /** An input method is at work on it. */
  const [isUnfinished, setIsUnfinished] = React.useState(false);
  const [seen, setSeen] = React.useState(q);
  /** On its way into the address. */
  const [sent, setSent] = React.useState<string | null>(null);
  if (q !== seen) {
    setSeen(q);
    setSent(null);
    if (q !== sent) setText(q);
  }
  const typed = text.trim();
  const send = React.useEffectEvent(() => {
    setSent(typed);
    onChange(typed);
  });
  React.useEffect(() => {
    if (typed === q || isUnfinished) return;
    const timer = setTimeout(send, typed ? DEBOUNCE_MS : 0);
    return () => clearTimeout(timer);
  }, [typed, q, isUnfinished]);
  return (
    <InputGroup className="shrink-0">
      <InputGroupAddon>
        {isLooking ? <Spinner aria-hidden /> : <Search />}
      </InputGroupAddon>
      <InputGroupInput
        ref={ref}
        type="search"
        value={text}
        maxLength={MAX_TYPED}
        placeholder={t("searchMessages")}
        aria-label={t("searchMessages")}
        // Firefox has no button of its own to clear it.
        className="[&::-webkit-search-cancel-button]:hidden"
        onChange={(event) => setText(event.target.value)}
        onCompositionStart={() => setIsUnfinished(true)}
        onCompositionEnd={(event) => {
          // Firefox tells of the last change only after this.
          setText(event.currentTarget.value);
          setIsUnfinished(false);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || isComposing(event) || !text) return;
          event.preventDefault();
          setText("");
        }}
      />
      {text && (
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            size="icon-xs"
            aria-label={t("clearSearch")}
            onClick={() => {
              setText("");
              ref.current?.focus();
            }}
          >
            <X />
          </InputGroupButton>
        </InputGroupAddon>
      )}
    </InputGroup>
  );
}

const NO_PEOPLE: ChatPerson[] = [];
const NO_HITS: ChatSearchHit[] = [];

/** In one conversation of the sidebar, and by one person. */
function SearchFilters({
  search,
  onChange,
  hits = NO_HITS,
}: {
  search: ChatSearchAddress;
  onChange: (search: ChatSearchAddress) => void;
  hits?: readonly ChatSearchHit[];
}) {
  const t = useTranslations("chat");
  const nameOf = useConversationName();
  const conversations = useSuspenseQuery(chatConversationsQuery()).data;
  const user = useMe()?.user;
  const candidates = useQuery(chatCandidatesQuery());
  const { conversationId, authorId } = search;

  const open = conversations.find((c) => c.id === conversationId);
  const active = candidates.data ?? NO_PEOPLE;
  const me: Person[] = user
    ? [{ id: user.id, name: user.name, image: user.image ?? null }]
    : [];
  const people: Person[] = [
    ...me,
    ...active.map((person) => ({
      ...person,
      status: liveCardStatus(person.status),
    })),
  ];
  // Of an account that is not active any more only a link tells.
  if (authorId && !people.some(({ id }) => id === authorId)) {
    const author = hits.find((hit) => hit.author?.id === authorId)?.author;
    if (author) people.push({ ...author, status: null });
  }
  const person = people.find(({ id }) => id === authorId);
  return (
    <div className="grid grid-cols-2 gap-2">
      <SearchSelect
        value={conversationId}
        onChange={(id) => onChange({ ...search, conversationId: id })}
        options={sortConversations(conversations).map((conversation) => ({
          value: conversation.id,
          label: nameOf(conversation),
          hint: conversation.project?.key,
        }))}
        placeholder={t("searchAnywhere")}
        noneLabel={t("searchAnywhere")}
        trigger={filterTrigger(
          t("searchIn"),
          open ? nameOf(open) : null,
          t("searchAnywhere")
        )}
      />
      {candidates.isError && !candidates.data ? (
        <p role="alert" className="text-xs text-destructive">
          {t("peopleLoadFailed")}{" "}
          <Button
            variant="link"
            size="xs"
            className="h-auto p-0"
            onClick={() => void candidates.refetch()}
          >
            {t("retry")}
          </Button>
        </p>
      ) : (
        <PersonPicker
          value={authorId}
          onChange={(id) => onChange({ ...search, authorId: id })}
          people={people}
          noneLabel={t("searchAnyone")}
          searchPlaceholder={t("searchPeople")}
          trigger={filterTrigger(
            t("searchFrom"),
            authorId && (person?.name ?? "—"),
            t("searchAnyone")
          )}
        />
      )}
    </div>
  );
}

/** Half as wide as the sidebar, with a list of full width. */
const filterTrigger = (
  label: string,
  value: string | null,
  none: string
): PickerTrigger => ({
  render: (
    <Button
      variant={value === null ? "outline" : "secondary"}
      size="sm"
      aria-label={label}
      title={value ?? undefined}
      className="w-full min-w-0 justify-between font-normal"
    />
  ),
  content: (
    <>
      <bdi className="truncate">{value ?? none}</bdi>
      <ChevronDown aria-hidden className="text-muted-foreground" />
    </>
  ),
});

/** Newest first, as the server gives them; a page at a time by the button. */
function SearchResults({
  found,
  messageId,
  onEscape,
}: {
  found: ReturnType<typeof useFound>;
  messageId: string | null;
  onEscape: () => void;
}) {
  const t = useTranslations("chat");
  const { refusal, hits, words, answered, failure, isLoadingMore } = found;
  const failed = failure && (
    <div
      role="alert"
      className="flex flex-col items-start gap-2 px-2 text-muted-foreground"
    >
      {failure}
      <Button variant="outline" size="sm" onClick={found.retry}>
        {isLoadingMore && <Spinner aria-hidden />}
        {t("retry")}
      </Button>
    </div>
  );
  const list = React.useRef<HTMLElement>(null);
  // Those of another search begin at the top. Where this one was left, the
  // router knows (by the attribute) when the page comes back to it.
  const last = React.useRef(answered);
  React.useLayoutEffect(() => {
    if (!answered || answered === last.current) return;
    if (last.current) list.current?.scrollTo({ top: 0 });
    last.current = answered;
  }, [answered]);
  return (
    <section
      ref={list}
      aria-label={t("searchResults")}
      aria-busy={found.isLooking}
      data-scroll-restoration-id="chat-search-results"
      className={cn(
        WORKSPACE_SIDEBAR_PADDING,
        "flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pt-0 text-sm"
      )}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        onEscape();
      }}
    >
      {refusal ? (
        <p className="px-2 text-muted-foreground">{refusal}</p>
      ) : (
        <>
          {found.isNewestOnly && (
            <p className="px-2 text-xs text-muted-foreground">
              {t("searchNewestOnly", { count: NEWEST_COVERED })}
            </p>
          )}
          {found.isOutdated && failed}
          {!hits && !failure && (
            <Spinner className="mx-auto text-muted-foreground" />
          )}
          {hits?.length === 0 && (
            <p className="px-2 text-muted-foreground">{t("searchNothing")}</p>
          )}
          {hits && hits.length > 0 && (
            <ul className="flex flex-col gap-0.5">
              {hits.map((hit) => (
                <li key={hit.messageId}>
                  <Hit
                    hit={hit}
                    words={words}
                    isOpen={hit.messageId === messageId}
                  />
                </li>
              ))}
            </ul>
          )}
          {failure && !found.isOutdated
            ? failed
            : hits &&
              found.hasMore && (
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0 self-center"
                  onClick={found.loadMore}
                >
                  {isLoadingMore && <Spinner aria-hidden />}
                  {t("loadMore")}
                </Button>
              )}
        </>
      )}
    </section>
  );
}

/** Who wrote it, when, where, and the part with the words. Opens it there. */
function Hit({
  hit,
  words,
  isOpen,
}: {
  hit: ChatSearchHit;
  words: readonly SearchWord[];
  isOpen: boolean;
}) {
  const tPeople = useTranslations("people");
  const ago = useTimeAgoText();
  const nameOf = useConversationName();
  const chatHref = useChatHref();
  const { name: systemName, textOf } = useSystemWords();
  const { messageId, rootId, conversation, author, fileName } = hit;
  const sentVia = useViaText()(hit.via);
  const system = systemOf(hit);
  const text = system ? textOf(system) : hit.excerpt;
  return (
    <Link
      href={chatHref(conversation.id, { threadId: rootId, messageId })}
      aria-current={isOpen ? "true" : undefined}
      className={cn(
        "flex flex-col gap-0.5 rounded-lg p-2 outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50",
        isOpen && "bg-muted"
      )}
    >
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="flex min-w-0 flex-1">
          <bdi className="truncate font-medium">
            {hit.isSystem
              ? systemName()
              : (author?.name ?? tPeople("deletedUser"))}
          </bdi>
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {ago(hit.createdAt)}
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
      <span className="flex min-w-0 text-xs text-muted-foreground">
        <bdi className="truncate">{nameOf(conversation)}</bdi>
      </span>
      {text && (
        // As wide as its text, as in the list of threads.
        <span className="flex">
          <span dir="auto" className="line-clamp-3 min-w-0 wrap-anywhere">
            <Marked text={text} words={words} />
          </span>
        </span>
      )}
      {fileName && (
        <span className="flex min-w-0 items-start gap-1 text-xs">
          <Paperclip aria-hidden className="mt-0.5 size-3 shrink-0" />
          <bdi className="line-clamp-2 min-w-0 wrap-anywhere">
            <Marked text={fileName} words={words} />
          </bdi>
        </span>
      )}
    </Link>
  );
}

/** The text with the words marked by color alone: letters stay joined. */
function Marked({
  text,
  words,
}: {
  text: string;
  words: readonly SearchWord[];
}) {
  let at = 0;
  return markWords(text, words).map((part) => {
    const key = at;
    at += part.text.length;
    return part.isMatch ? (
      <mark key={key} className="rounded-xs bg-primary/20 text-inherit">
        {part.text}
      </mark>
    ) : (
      <React.Fragment key={key}>{part.text}</React.Fragment>
    );
  });
}
