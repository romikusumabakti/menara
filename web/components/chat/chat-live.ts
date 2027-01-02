import type { InfiniteData, Query, QueryClient } from "@tanstack/react-query";
import type {
  ChatConversationSummary,
  ChatEvent,
  ChatMessage,
  ChatMessagePage,
  ChatNotice,
  ChatSearchHit,
  ChatSearchResult,
  ChatThreadList,
  ChatThreadPage,
} from "@/lib/chat/types";
import { UNREAD_CAP } from "@/lib/chat/unread-cap";
import { mentionedUsers } from "@/lib/mentions";
import {
  chatConversationsQuery,
  chatMessagesKey,
  chatPeopleQuery,
  chatSearchesKey,
  chatThreadQuery,
  chatThreadsQuery,
  chatUnlistedQuery,
  getMessage,
  getNewer,
} from "@/web/api/chat";
import { ApiError } from "@/web/api/client";
import { bellQuery, isChatNotice } from "@/web/api/notifications";
import { ME_QUERY_KEY } from "@/web/query-client";
import { editedConversations, forgetEdits, forgetEditsOf } from "./chat-drafts";

// Keeps the loaded chat data current. A live event only names what changed;
// the message is read through the API and put into the loaded pages.
//
// Three things can overlap: several events for one message, the answer to the
// user's own write, and a fetch of the pages themselves (a refetch, or an
// older page), which replaces the pages with what it read or found earlier.
// So there is one read at a time per message, and it is written only if no
// fetch of pages ran since it began; else it is read again.
//
// Events get lost, and nobody is told which. So a message that belongs after
// the last loaded one is never read by itself, which would leave a hole where
// the lost ones are: what follows the last loaded one is read instead
// (`syncTail`). Everything else, an edit or a reaction, reads the message.

/** One loaded channel or thread. */
type Window = InfiniteData<ChatMessagePage | ChatThreadPage>;
type WindowQuery = Query<Window>;

/** Which message, and so in which windows it belongs. */
export type ChatTarget = Pick<ChatMessage, "id" | "conversationId" | "rootId">;

type Job = {
  again: boolean;
  /** Only its being there is wanted: what is loaded of it is not older. */
  isNew: boolean;
  done: Promise<void>;
};

/** Reads what follows the last loaded message of one window. */
type TailJob = {
  /** The newest message asked for since the last read began. */
  wanted: string | null;
  done: Promise<void>;
};

type SearchQuery = Query<InfiniteData<ChatSearchResult>>;

/**
 * Up to which message a conversation, or a thread by its first message, is
 * being marked read right now, and whether that was the newest the bell knew
 * of. Never changed, only replaced.
 */
type Reading = ReadonlyMap<string, { messageId: string; isNewest: boolean }>;

type Renewals = {
  searches: Set<SearchQuery>;
  /** When they run at the latest. */
  until: number;
  timer?: ReturnType<typeof setTimeout>;
};

type LiveState = {
  jobs: Map<string, Job>;
  tails: Map<WindowQuery, TailJob>;
  /** Messages known to be deleted. Ids are never used again. */
  gone: Set<string>;
  /** How many fetches of pages have started. */
  fetches: number;
  reading: Reading;
  readingListeners: Set<() => void>;
  /**
   * Messages without a text to read any more, deleted ones above all, and
   * closed conversations. What searches found of them does not show, whenever
   * their answers come. Never changed, only replaced.
   */
  unreadable: ReadonlySet<string>;
  unreadableListeners: Set<() => void>;
  /** Those of them that were only not found, and may be again. */
  closed: Map<string, "message" | "conversation">;
  /** Hits that are being compared with their messages. */
  hits: Map<string, { again: boolean }>;
  /** Searches that are to run again soon. */
  renewals: Renewals;
  /** Searches whose last renewal failed, until they are tried again. */
  retries: Map<SearchQuery, ReturnType<typeof setTimeout>>;
  /** Single messages that are being read, since they last changed. */
  reads: Map<string, Promise<ChatMessage>>;
  /** Refetch a list soon. */
  conversations: () => void;
  threads: () => void;
};

const states = new WeakMap<QueryClient, LiveState>();

function stateOf(client: QueryClient): LiveState {
  const known = states.get(client);
  if (known) return known;
  const state: LiveState = {
    jobs: new Map(),
    tails: new Map(),
    gone: new Set(),
    fetches: 0,
    reading: new Map(),
    readingListeners: new Set(),
    unreadable: new Set(),
    unreadableListeners: new Set(),
    closed: new Map(),
    hits: new Map(),
    renewals: { searches: new Set(), until: 0 },
    retries: new Map(),
    reads: new Map(),
    conversations: createRefresh(client, chatConversationsQuery().queryKey),
    threads: createRefresh(client, chatThreadsQuery().queryKey),
  };
  states.set(client, state);
  client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const { query, action } = event;
    if (action.type === "success" && !action.manual) {
      const [module, kind, id] = query.queryKey;
      if (module === "chat" && kind === "search") {
        readUnlisted(client, query as SearchQuery);
      }
      if (module === "chat" && kind === "conversations") {
        const list = query.state.data as ChatConversationSummary[];
        setReadable(
          client,
          list.map((entry) => entry.id)
        );
        void recheckMessages(client);
        // Off screen nothing else tells that a conversation closed.
        for (const id of editedConversations()) {
          if (list.some((entry) => entry.id === id)) continue;
          void client.prefetchQuery(chatUnlistedQuery(id));
        }
        // Read before the mark was stored: nobody waits for what is read. An
        // answer from just after that counts it no more, and it is taken off
        // twice: too low for a moment, until the list is read again once the
        // mark is done (`setReading`).
        for (const [id, { messageId }] of state.reading) {
          patchRead(client, id, messageId);
          const replies = repliesBeingRead(client, id, messageId);
          if (!replies) continue;
          patchConversation(client, replies.conversationId, ({ count }) => ({
            count: less(count, replies.count),
          }));
        }
      }
      if (module === "chat" && kind === "threads") {
        for (const [id, { messageId }] of state.reading) {
          const replies = repliesBeingRead(client, id, messageId);
          if (!replies) continue;
          patchThread(client, id, ({ unread }) => less(unread, replies.count));
        }
      }
      if (module === "chat" && kind === "unlisted") {
        if (action.data === "closed") {
          setClosed(client, String(id));
          forgetConversation(client, String(id));
        } else setReadable(client, [String(id)]);
      }
    }
    if (!isWindow(query)) return;
    if (action.type === "fetch") state.fetches++;
    if (action.type === "error" && isNotFound(action.error)) {
      const id = conversationOf(query);
      if (id) forgetConversation(client, id);
      if (id && query.queryKey[1] === "messages") {
        setClosed(client, id);
        unlist(client, id);
      } else {
        const rootId = String(query.queryKey[2]);
        renewThread(client, rootId);
        forgetEdits((at) => at.rootId === rootId || at.messageId === rootId);
      }
      refreshLists(client);
    }
  });
  return state;
}

/** Nobody else in the direct conversation has an active account any more. */
const isAlone = (error: unknown) =>
  error instanceof ApiError && error.code === "chatNoOneLeft";

/**
 * After a refused write: no event tells that a conversation became read-only,
 * and the list says so.
 */
export function learnFromRefusal(client: QueryClient, error: unknown): void {
  if (!isAlone(error)) return;
  for (const queryKey of [
    chatConversationsQuery().queryKey,
    ["chat", "unlisted"],
  ]) {
    void client.invalidateQueries({ queryKey });
  }
}

export function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/** Whose session this tab holds. */
export function currentUser(
  client: QueryClient
): { id: string; name: string } | null {
  const me = client.getQueryData<{
    user: { id: string; name: string };
  } | null>(ME_QUERY_KEY);
  return me?.user ?? null;
}

// The lists. One message in General reaches every open browser at the same
// moment, and those that show it all mark it read, so the refetches are
// spread out and kept apart.
const SETTLE_MS = 250;
const SPREAD_MS = 1500;
const MIN_GAP_MS = 2000;

/** Refetches a list soon; every call is covered by a refetch after it. */
function createRefresh(client: QueryClient, queryKey: readonly string[]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    if (timer) return;
    const now = Date.now();
    const at = Math.max(
      now + SETTLE_MS + Math.random() * SPREAD_MS,
      // A clock set back must not hold it up.
      Math.min(last, now) + MIN_GAP_MS
    );
    timer = setTimeout(() => {
      timer = undefined;
      last = Date.now();
      void client.invalidateQueries({ queryKey });
    }, at - now);
  };
}

/**
 * What the user has unread changed through themselves, here or elsewhere. An
 * answer under way may be from before that, and would undo what is shown.
 */
function refreshAfterReading(
  client: QueryClient,
  ...lists: ("conversations" | "threads")[]
): void {
  const queries = {
    conversations: chatConversationsQuery(),
    threads: chatThreadsQuery(),
  };
  for (const list of lists) {
    const { queryKey } = queries[list];
    // The first load has nothing to go back to.
    if (client.getQueryData<unknown>(queryKey) !== undefined) {
      void client.cancelQueries({ queryKey });
    }
    stateOf(client)[list]();
  }
}

function refreshLists(client: QueryClient): void {
  const { conversations, threads } = stateOf(client);
  conversations();
  threads();
}

function patchConversation(
  client: QueryClient,
  id: string,
  edit: (summary: ChatConversationSummary) => Partial<ChatConversationSummary>
): void {
  client.setQueryData(chatConversationsQuery().queryKey, (list) =>
    list?.map((entry) =>
      entry.id === id ? { ...entry, ...edit(entry) } : entry
    )
  );
}

const summaryOf = (client: QueryClient, id: string) =>
  client
    .getQueryData(chatConversationsQuery().queryKey)
    ?.find((entry) => entry.id === id);

/** What remains of a number at its cap is for the server to say. */
const less = (count: number, read: number) =>
  count >= UNREAD_CAP ? count : Math.max(0, count - read);

/** The messages of a channel or thread that are loaded, in any stretch. */
function loaded(queries: WindowQuery[]) {
  const windows = queries.flatMap((query) => query.state.data ?? []);
  const messages = new Map(
    windows
      .flatMap(({ pages }) => pages.flatMap((page) => page.messages))
      .map((message) => [message.id, message])
  );
  return {
    messages: [...messages.values()],
    atEnd: windows.some(({ pages }) => pages.at(-1)?.hasNewer === false),
  };
}

/**
 * Shows in the list that the channel is read up to this message, as far as
 * the loaded messages tell. In a direct conversation every message of the
 * others counts, like a mention.
 */
function patchRead(
  client: QueryClient,
  conversationId: string,
  messageId: string
): void {
  const me = currentUser(client);
  const { messages, atEnd } = loaded(
    client.getQueryCache().findAll({
      queryKey: chatMessagesKey(conversationId),
    }) as Query[] as WindowQuery[]
  );
  const others = messages.filter((message) => message.author?.id !== me?.id);
  const people =
    client.getQueryData(chatPeopleQuery(conversationId).queryKey) ??
    (me ? [me] : []);
  patchConversation(client, conversationId, (summary) => {
    const from = summary.lastReadId ?? "";
    if (messageId <= from) return {};
    const counted = others.filter(
      ({ id, body }) =>
        id > from &&
        id <= messageId &&
        body !== null &&
        (summary.kind === "direct" ||
          (body.includes("@") &&
            mentionedUsers(body, people).some(({ id }) => id === me?.id)))
    );
    return {
      lastReadId: messageId,
      unread:
        summary.unread && (!atEnd || others.some(({ id }) => id > messageId)),
      count: less(summary.count, counted.length),
    };
  });
}

/**
 * The replies of a thread that is being marked read up to this message which
 * the server may still count as unread, as far as they are loaded; null for a
 * channel, and while the thread's marker is not known.
 */
function repliesBeingRead(
  client: QueryClient,
  rootId: string,
  messageId: string
): { conversationId: string; count: number } | null {
  const windows = client.getQueryCache().findAll({
    queryKey: chatThreadQuery(rootId).queryKey,
  }) as Query[] as WindowQuery[];
  const pages = windows.flatMap((query) => query.state.data?.pages ?? []);
  const conversationId = pages
    .flatMap((page) => ("root" in page ? page.root : []))
    .at(0)?.conversationId;
  if (!conversationId) return null;
  const summary = summaryOf(client, conversationId);
  const isDirect = summary?.kind === "direct";
  const marker = pages
    .map((page) => ("root" in page ? page.lastReadId : null))
    .reduce((a, b) => ((a ?? "") > (b ?? "") ? a : b), null);
  // Everybody in a direct conversation follows from the first reply on: there
  // was none yet when it was loaded.
  const from = marker ?? (isDirect ? "" : null);
  if (from === null) return null;
  const me = currentUser(client);
  const people =
    client.getQueryData(chatPeopleQuery(conversationId).queryKey) ??
    (me ? [me] : []);
  const isCounted = (body: string) =>
    !summary?.muted ||
    (!isDirect &&
      mentionedUsers(body, people).some((person) => person.id === me?.id));
  const { length: count } = loaded(windows).messages.filter(
    ({ id, author, body }) =>
      id > from &&
      id <= messageId &&
      author?.id !== me?.id &&
      body !== null &&
      isCounted(body)
  );
  return { conversationId, count };
}

/** It is read up to this message; the list's own refetch settles the rest. */
export function showRead(
  client: QueryClient,
  conversationId: string,
  messageId: string
): void {
  patchRead(client, conversationId, messageId);
  readInBell(client, conversationId, messageId);
  // Its threads have their own markers.
  refreshAfterReading(client, "conversations");
}

/**
 * The channel, or the thread by its first message, is about to be marked read
 * up to this message: a list that is read until that is done does not count
 * what is on screen as waiting. Null when it is done, or will not be: then the
 * list tells.
 */
export function setReading(
  client: QueryClient,
  placeId: string,
  messageId: string | null
): void {
  const state = stateOf(client);
  const reading = new Map(state.reading);
  if (messageId) {
    const isNewest =
      reading.get(placeId)?.isNewest ||
      !client
        .getQueryData(bellQuery().queryKey)
        ?.rows.some(
          (row) =>
            isChatNotice(row) &&
            placeOf(row) === placeId &&
            row.messageId > messageId
        );
    reading.set(placeId, { messageId, isNewest });
  } else if (reading.delete(placeId)) {
    state.conversations();
    if (isListedThread(client, placeId)) state.threads();
  } else return;
  state.reading = reading;
  for (const listener of state.readingListeners) listener();
}

export const readingNow = (client: QueryClient) => stateOf(client).reading;

export function watchReading(
  client: QueryClient,
  listener: () => void
): () => void {
  const { readingListeners } = stateOf(client);
  readingListeners.add(listener);
  return () => {
    readingListeners.delete(listener);
  };
}

/** Where a row of the bell stands, as `setReading` names it. */
const placeOf = ({ rootId, conversation }: ChatNotice) =>
  rootId ?? conversation.id;

/**
 * Whether the bell's row waits for its place to be marked read. Where that
 * goes up to the newest, a row that counts one more waits too: the bell may
 * hear of a message before the page shows it.
 */
export function isBeingRead(reading: Reading, row: ChatNotice): boolean {
  const upTo = reading.get(placeOf(row));
  return !!upTo && (upTo.isNewest || row.messageId <= upTo.messageId);
}

/**
 * Takes what is read up to this message out of the bell. The server's word
 * for it comes a moment later, and so would an answer from before.
 */
function readInBell(
  client: QueryClient,
  placeId: string,
  messageId: string
): void {
  const { queryKey } = bellQuery();
  client.setQueryData(queryKey, (bell) => {
    const rows = bell?.rows.filter(
      (row) =>
        !(
          isChatNotice(row) &&
          placeOf(row) === placeId &&
          row.messageId <= messageId
        )
    );
    // Undefined leaves it as it is, also if it waits to be read again.
    if (!(bell && rows) || rows.length === bell.rows.length) return undefined;
    const gone = bell.rows.length - rows.length;
    return { rows, unread: Math.max(0, bell.unread - gone) };
  });
  if (client.getQueryState(queryKey)?.fetchStatus === "fetching") {
    void client.invalidateQueries({ queryKey });
  }
}

/** The bell may know of something unread before the list does. */
export function showUnread(client: QueryClient, conversationId: string): void {
  patchConversation(client, conversationId, () => ({ unread: true }));
  stateOf(client).conversations();
}

/**
 * Shows in the list that the user wrote this message: a direct conversation
 * comes into it with its first one, and stands by its newest.
 */
export function showWritten(
  client: QueryClient,
  { conversationId, rootId, createdAt }: ChatMessage
): void {
  const { queryKey } = chatConversationsQuery();
  const entry = summaryOf(client, conversationId);
  if (!entry) void client.invalidateQueries({ queryKey });
  if (entry?.kind !== "direct" || rootId) return;
  patchConversation(client, conversationId, ({ lastMessageAt }) => ({
    // A newer one of somebody else may be listed already.
    lastMessageAt:
      lastMessageAt && Date.parse(lastMessageAt) > Date.parse(createdAt)
        ? lastMessageAt
        : createdAt,
  }));
  refreshAfterReading(client, "conversations");
}

/**
 * The user took it back, also when it stays for its replies. What the newest
 * one is now, the list tells.
 */
export function showDeleted(
  client: QueryClient,
  { id, conversationId, rootId }: ChatTarget
): void {
  setDeleted(client, id);
  if (!rootId && summaryOf(client, conversationId)?.kind === "direct") {
    refreshAfterReading(client, "conversations");
  }
}

/** Changes the number of unread replies of a thread in the list. */
function patchThread(
  client: QueryClient,
  rootId: string,
  unread: (entry: ChatThreadList["threads"][number]) => number
): void {
  client.setQueryData(
    chatThreadsQuery().queryKey,
    (list) =>
      list && {
        ...list,
        pages: list.pages.map((page) => ({
          ...page,
          threads: page.threads.map((entry) =>
            entry.root.id === rootId
              ? { ...entry, unread: unread(entry) }
              : entry
          ),
        })),
      }
  );
}

const isListedThread = (client: QueryClient, rootId: string) =>
  client
    .getQueryData(chatThreadsQuery().queryKey)
    ?.pages.some(({ threads }) =>
      threads.some(({ root }) => root.id === rootId)
    ) ?? false;

/** As `showRead`, for a thread, whose replies count for its conversation. */
export function showThreadRead(
  client: QueryClient,
  rootId: string,
  messageId: string
): void {
  readInBell(client, rootId, messageId);
  const me = currentUser(client);
  const windows = client.getQueryCache().findAll({
    queryKey: chatThreadQuery(rootId).queryKey,
  }) as Query[] as WindowQuery[];
  const { messages, atEnd } = loaded(windows);
  const left = messages.filter(
    ({ id, author }) => id > messageId && author?.id !== me?.id
  ).length;
  const entry = client
    .getQueryData(chatThreadsQuery().queryKey)
    ?.pages.flatMap((page) => page.threads)
    .find((thread) => thread.root.id === rootId);
  if (atEnd && entry && entry.unread > left) {
    patchThread(client, rootId, () => left);
    patchConversation(client, entry.conversationId, ({ count }) => ({
      count: less(count, entry.unread - left),
    }));
  }
  // Opened again from the cache, it must not start where it did this time.
  for (const query of windows) if (!isLive(query)) query.invalidate();
  change(client, windows.filter(isLive), (window) => ({
    ...window,
    pages: window.pages.map((page) =>
      "root" in page && (page.lastReadId ?? "") < messageId
        ? { ...page, lastReadId: messageId }
        : page
    ),
  }));
  refreshAfterReading(client, "conversations", "threads");
}

/** Takes a conversation that is not theirs to open any more off the lists. */
function unlist(client: QueryClient, conversationId: string | null): void {
  client.setQueryData(chatConversationsQuery().queryKey, (list) =>
    list?.filter((entry) => entry.id !== conversationId)
  );
  client.setQueryData(
    chatThreadsQuery().queryKey,
    (list) =>
      list && {
        ...list,
        pages: list.pages.map((page) => ({
          ...page,
          threads: page.threads.filter(
            (thread) => thread.conversationId !== conversationId
          ),
        })),
      }
  );
}

// What searches found. Their pages stay as they were read: what of them may
// show is decided where they are shown (`isReadable`), so no answer that was
// under way brings back what is gone.

export const unreadableNow = (client: QueryClient) =>
  stateOf(client).unreadable;

export function watchUnreadable(
  client: QueryClient,
  listener: () => void
): () => void {
  const { unreadableListeners } = stateOf(client);
  unreadableListeners.add(listener);
  return () => {
    unreadableListeners.delete(listener);
  };
}

function replaceUnreadable(
  client: QueryClient,
  unreadable: ReadonlySet<string>
): void {
  const state = stateOf(client);
  if (unreadable.size === state.unreadable.size) return;
  state.unreadable = unreadable;
  for (const listener of state.unreadableListeners) listener();
}

/** Without a text for good: a deleted message. */
function setDeleted(client: QueryClient, id: string): void {
  const { unreadable, closed } = stateOf(client);
  closed.delete(id);
  replaceUnreadable(client, new Set([...unreadable, id]));
}

/** Not found: deleted, or not theirs to open now. */
function setNotFound(
  client: QueryClient,
  id: string,
  kind: "message" | "conversation"
): void {
  const { unreadable, closed } = stateOf(client);
  if (unreadable.has(id)) return;
  closed.set(id, kind);
  replaceUnreadable(client, new Set([...unreadable, id]));
}

/** What was changed in it and not saved can be saved no more. */
function setClosed(client: QueryClient, conversationId: string): void {
  setNotFound(client, conversationId, "conversation");
  forgetEdits((at) => at.conversationId === conversationId);
}

/** What was not found and is the user's to open, maybe again. */
function setReadable(client: QueryClient, ids: readonly string[]): void {
  const { unreadable, closed } = stateOf(client);
  const found = ids.filter((id) => closed.delete(id));
  replaceUnreadable(client, unreadable.difference(new Set(found)));
}

/** At sign-out: the next person may be able to open it. */
export function forgetClosed(client: QueryClient): void {
  setReadable(client, [...stateOf(client).closed.keys()]);
}

/**
 * With a new list of conversations, messages that were not found may be there
 * again. A search that holds one of them tells, once it is asked anew; until
 * then it stays hidden, for the message may as well be deleted.
 */
async function recheckMessages(client: QueryClient): Promise<void> {
  const cache = client.getQueryCache();
  const ids = [...stateOf(client).closed]
    .filter(([, kind]) => kind === "message")
    .map(([id]) => id);
  if (ids.length === 0) return;
  const searches = searchesWith(client, (hit) => ids.includes(hit.messageId));
  const [shown, others] = [
    searches.filter((query) => query.isActive()),
    searches.filter((query) => !query.isActive()),
  ];
  for (const query of others) cache.remove(query);
  await renew(client, shown);
  const isAnswered = ({ state }: SearchQuery) =>
    state.status === "success" &&
    state.fetchStatus === "idle" &&
    !state.isInvalidated;
  if (shown.every(isAnswered)) setReadable(client, ids);
}

/**
 * Whether a hit may show: it is there, in a conversation of the list. A direct
 * one can be open to the user without being listed.
 */
export const isReadable = (
  { messageId, conversation }: ChatSearchHit,
  unreadable: ReadonlySet<string>,
  list: readonly ChatConversationSummary[]
): boolean =>
  !(unreadable.has(messageId) || unreadable.has(conversation.id)) &&
  (conversation.kind === "direct" ||
    list.some((entry) => entry.id === conversation.id));

/** The searches, on screen or not, that found such a message. */
function searchesWith(
  client: QueryClient,
  isMeant: (hit: ChatSearchHit) => boolean
): SearchQuery[] {
  const searches = client.getQueryCache().findAll({
    queryKey: chatSearchesKey,
  }) as Query[] as SearchQuery[];
  return searches.filter(({ state }) =>
    state.data?.pages.some(({ items }) => items.some(isMeant))
  );
}

/** Pauses before a search that could not be renewed is tried again. */
const RETRY_AFTER_MS = [5000, 15_000, 45_000];

/**
 * Those not on screen search again when they are next shown. One that fails is
 * tried again a few times, after this has resolved: until then a text that was
 * edited away stays beside the error.
 */
async function renew(
  client: QueryClient,
  searches: Iterable<SearchQuery>,
  tries = 0
): Promise<void> {
  await Promise.all(
    [...searches].map(async (query) => {
      const answers = query.state.dataUpdateCount;
      await client.invalidateQueries({ queryKey: query.queryKey, exact: true });
      void retryLater(client, query, answers, tries);
    })
  );
}

/** Unless the search was answered after its first `answers`. */
async function retryLater(
  client: QueryClient,
  query: SearchQuery,
  answers: number,
  tries: number
): Promise<void> {
  // Without a network it is under way until there is one.
  await untilIdle(client, query);
  const { dataUpdateCount, error } = query.state;
  const pause = RETRY_AFTER_MS[tries];
  if (
    dataUpdateCount > answers ||
    pause === undefined ||
    !query.isActive() ||
    isRefusedForGood(error)
  ) {
    return;
  }
  const { retries } = stateOf(client);
  const wait = error instanceof ApiError && error.params?.retryAfterSeconds;
  clearTimeout(retries.get(query));
  retries.set(
    query,
    setTimeout(
      () => {
        retries.delete(query);
        const { state } = query;
        // More results, which may have come meanwhile, renew no earlier ones.
        const isAnswered =
          state.dataUpdateCount > answers && !state.fetchMeta?.fetchMore;
        if (!isAnswered) void renew(client, [query], tries + 1);
      },
      typeof wait === "number" ? wait * 1000 : pause
    )
  );
}

/** Signed out, or the conversation is not theirs: asking again helps nobody. */
const isRefusedForGood = (error: unknown) =>
  error instanceof ApiError && [401, 403, 404].includes(error.status);

const RENEW_AFTER_MS = 2000;
const RENEW_WITHIN_MS = 10_000;

/**
 * Once for edits that follow each other: every search counts against the
 * user's 60 a minute.
 */
function renewSoon(client: QueryClient, searches: SearchQuery[]): void {
  const { renewals } = stateOf(client);
  if (searches.length === 0) return;
  const now = Date.now();
  if (renewals.searches.size === 0) renewals.until = now + RENEW_WITHIN_MS;
  for (const query of searches) renewals.searches.add(query);
  clearTimeout(renewals.timer);
  renewals.timer = setTimeout(
    () => {
      const due = [...renewals.searches];
      renewals.searches.clear();
      void renew(client, due);
    },
    Math.max(0, Math.min(RENEW_AFTER_MS, renewals.until - now))
  );
}

/** A thread that is not there any more takes along only what is in it. */
function renewThread(client: QueryClient, rootId: string): void {
  const { unreadable } = stateOf(client);
  void renew(
    client,
    searchesWith(
      client,
      (hit) =>
        (hit.rootId ?? hit.messageId) === rootId &&
        !unreadable.has(hit.messageId)
    )
  );
}

/** A channel the user just got into may be found before it is listed. */
function readUnlisted(client: QueryClient, search: SearchQuery): void {
  const { queryKey } = chatConversationsQuery();
  const list = client.getQueryData(queryKey);
  const hits = search.state.data?.pages.flatMap((page) => page.items);
  if (
    list &&
    hits?.some(
      ({ conversation: { id, kind } }) =>
        kind !== "direct" && !list.some((entry) => entry.id === id)
    )
  ) {
    void client.invalidateQueries({ queryKey });
  }
}

/** Reads a message once for all who ask since it last changed. */
function readMessage(client: QueryClient, id: string): Promise<ChatMessage> {
  const { reads } = stateOf(client);
  const running = reads.get(id);
  if (running) return running;
  const read = getMessage(id).finally(() => {
    if (reads.get(id) === read) reads.delete(id);
  });
  reads.set(id, read);
  return read;
}

/**
 * After a change of a message that a search found, or may be finding: reads it
 * and, only if its text is another one, has those searches run again soon.
 * Never rejects.
 */
export async function syncHit(client: QueryClient, id: string): Promise<void> {
  const { hits, reads } = stateOf(client);
  reads.delete(id);
  const running = hits.get(id);
  if (running) {
    running.again = true;
    return;
  }
  const job = { again: false };
  hits.set(id, job);
  const isIt = (hit: ChatSearchHit) => hit.messageId === id;
  try {
    do {
      job.again = false;
      await Promise.all(
        client
          .getQueryCache()
          .findAll({ queryKey: chatSearchesKey })
          .map((query) => untilIdle(client, query))
      );
      if (searchesWith(client, isIt).length === 0) continue;
      try {
        const { deleted, editedAt } = await readMessage(client, id);
        if (deleted) setDeleted(client, id);
        else {
          renewSoon(
            client,
            searchesWith(
              client,
              (hit) => isIt(hit) && hit.editedAt !== editedAt
            )
          );
        }
      } catch (error) {
        if (isNotFound(error)) setNotFound(client, id, "message");
        // They tell whether it can be read.
        else renewSoon(client, searchesWith(client, isIt));
      }
    } while (job.again);
  } finally {
    hits.delete(id);
  }
}

/** Whether the message would be among the loaded ones, if it still existed. */
export function isWithin(
  messages: readonly Pick<ChatMessage, "id">[],
  { hasOlder, hasNewer }: Pick<ChatMessagePage, "hasOlder" | "hasNewer">,
  messageId: string
): boolean {
  const [first, last] = [messages[0], messages.at(-1)];
  return (
    (!hasOlder || (first !== undefined && first.id < messageId)) &&
    (!hasNewer || (last !== undefined && last.id > messageId))
  );
}

/** The conversation of a window; null for a thread that never loaded. */
function conversationOf(query: Query): string | null {
  const [, kind, id] = query.queryKey;
  if (kind === "messages") return String(id);
  const data = query.state.data as InfiniteData<ChatThreadPage> | undefined;
  return data?.pages[0]?.root.conversationId ?? null;
}

/**
 * After a 404: the whole conversation may be closed, and none of its text may
 * show again. What is not on screen is dropped, and loads anew if it is only
 * a thread that went; what is on screen is read again.
 */
export function forgetConversation(client: QueryClient, id: string): void {
  const windows = client.getQueryCache().findAll({
    predicate: (query) => isWindow(query) && conversationOf(query) === id,
  });
  for (const query of windows) {
    if (!query.isActive()) client.getQueryCache().remove(query);
    else if (!isNotFound(query.state.error)) {
      void client.invalidateQueries({ queryKey: query.queryKey, exact: true });
    }
  }
}

/** Resolves once no request for the query is under way. */
export function untilIdle(
  client: QueryClient,
  query: Pick<Query, "queryHash" | "state">
): Promise<void> {
  const cache = client.getQueryCache();
  if (query.state.fetchStatus === "idle" || !cache.get(query.queryHash)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const off = cache.subscribe((event) => {
      if (event.query.queryHash !== query.queryHash) return;
      if (event.type === "removed" || query.state.fetchStatus === "idle") {
        off();
        resolve();
      }
    });
  });
}

function isWindow(query: Query): boolean {
  const [module, kind] = query.queryKey;
  return module === "chat" && (kind === "messages" || kind === "thread");
}

/** A channel's message can also be the root of an open thread. */
function windowsOf(client: QueryClient, target: ChatTarget): WindowQuery[] {
  const cache = client.getQueryCache();
  const thread = cache.findAll({
    queryKey: chatThreadQuery(target.rootId ?? target.id).queryKey,
  });
  const channel = target.rootId
    ? []
    : cache.findAll({ queryKey: chatMessagesKey(target.conversationId) });
  return [...channel, ...thread] as Query[] as WindowQuery[];
}

/** On screen, or being loaded for it. */
const isLive = (query: WindowQuery) =>
  query.isActive() || query.state.fetchStatus !== "idle";

const hasRoot = (page: ChatMessagePage | ChatThreadPage, id: string) =>
  "root" in page && page.root.id === id;

const has = ({ pages }: Window, id: string) =>
  pages.some(
    (page) => hasRoot(page, id) || page.messages.some((m) => m.id === id)
  );

/** Whether the message lies in the window's stretch, or right after its end. */
function belongs({ pages }: Window, { id, rootId }: ChatTarget): boolean {
  const first = pages[0];
  // The root of the open thread is not one of its replies.
  if (!first || ("root" in first && !rootId)) return false;
  const ids = pages.flatMap((page) => page.messages.map((m) => m.id));
  const [oldest] = ids;
  const newest = ids.at(-1);
  return (
    (!first.hasOlder || (oldest !== undefined && id > oldest)) &&
    (!pages.at(-1)?.hasNewer || (newest !== undefined && id < newest))
  );
}

const shows = (window: Window, target: ChatTarget) =>
  has(window, target.id) || belongs(window, target);

const newestOf = ({ pages }: Window) =>
  pages.flatMap((page) => page.messages).at(-1)?.id;

/** Whether it belongs after the last message of a window that has the end. */
const isBeyond = (window: Window, target: ChatTarget) =>
  belongs(window, target) &&
  !window.pages.at(-1)?.hasNewer &&
  target.id > (newestOf(window) ?? "");

function put(window: Window, message: ChatMessage): Window {
  const { id } = message;
  if (has(window, id)) {
    return {
      ...window,
      pages: window.pages.map((page) =>
        hasRoot(page, id)
          ? { ...page, root: message }
          : {
              ...page,
              messages: page.messages.map((m) => (m.id === id ? message : m)),
            }
      ),
    };
  }
  if (!belongs(window, message)) return window;
  // Ids are in the order the messages were stored.
  const at = Math.max(
    0,
    window.pages.findLastIndex((page) => page.messages.some((m) => m.id < id))
  );
  return {
    ...window,
    pages: window.pages.map((page, index) => {
      if (index !== at) return page;
      const next = page.messages.findIndex((m) => m.id > id);
      return {
        ...page,
        messages: page.messages.toSpliced(
          next === -1 ? page.messages.length : next,
          0,
          message
        ),
      };
    }),
  };
}

/** Adds the page that follows the window's last message. */
function append(window: Window, next: ChatMessagePage): Window {
  const added = next.messages.filter(({ id }) => !has(window, id));
  if (added.length === 0 && !next.hasNewer) return window;
  return {
    ...window,
    pages: window.pages.map((page, index) =>
      index < window.pages.length - 1
        ? page
        : {
            ...page,
            messages: [...page.messages, ...added],
            hasNewer: next.hasNewer,
          }
    ),
  };
}

function takeOut(window: Window, id: string): Window {
  if (!window.pages.some((page) => page.messages.some((m) => m.id === id))) {
    return window;
  }
  return {
    ...window,
    pages: window.pages.map((page) => ({
      ...page,
      messages: page.messages.filter((m) => m.id !== id),
    })),
  };
}

function change(
  client: QueryClient,
  windows: WindowQuery[],
  edit: (window: Window) => Window
): void {
  for (const query of windows) {
    const { data, status } = query.state;
    // Gone with its session: writing would make it again for the next one.
    if (client.getQueryCache().get(query.queryHash) !== query) continue;
    // One whose last refetch failed stays marked as such until it is read
    // again: writing to it would pass it off as current.
    if (!data || status === "error") continue;
    const next = edit(data);
    if (next === data) continue;
    // Off screen and marked to be read again: writing takes the mark off.
    const isMarked = query.state.isInvalidated;
    client.setQueryData(query.queryKey, next);
    if (isMarked) query.invalidate();
  }
}

const isIdle = (query: Query | WindowQuery) =>
  query.state.fetchStatus === "idle";

/**
 * Waits for fetches under way, and reads again what could not be read. All
 * are idle when it resolves, unless another one started in that very moment:
 * whoever writes checks again.
 */
async function settle(
  client: QueryClient,
  windows: WindowQuery[]
): Promise<void> {
  await Promise.all(windows.map((query) => untilIdle(client, query)));
  await Promise.all(
    windows
      .filter(
        (query) =>
          query.isActive() &&
          query.state.status === "error" &&
          // Final until the next catch-up. Asked again here, each 404 would
          // have the conversation read again, and this job wait for that.
          !isNotFound(query.state.error)
      )
      .map(({ queryKey }) => client.refetchQueries({ queryKey, exact: true }))
  );
}

/**
 * Reads what follows the last loaded message of a window that has the end, if
 * this message is not among the loaded ones by then. One read at a time per
 * window: a burst of messages is joined. With more than one request brings,
 * the window no longer has the end, as after a long absence.
 */
function syncTail(
  client: QueryClient,
  query: WindowQuery,
  target: ChatTarget
): Promise<void> {
  const { tails } = stateOf(client);
  const running = tails.get(query);
  if (running) {
    if (target.id > (running.wanted ?? "")) running.wanted = target.id;
    return running.done;
  }
  const job: TailJob = { wanted: target.id, done: Promise.resolve() };
  tails.set(query, job);
  job.done = runTail(client, query, target, job);
  return job.done;
}

async function runTail(
  client: QueryClient,
  query: WindowQuery,
  target: ChatTarget,
  job: TailJob
): Promise<void> {
  const state = stateOf(client);
  const { conversationId, rootId } = target;
  try {
    while (job.wanted) {
      const { wanted } = job;
      await settle(client, [query]);
      // Gone with its session.
      if (client.getQueryCache().get(query.queryHash) !== query) return;
      if (!isIdle(query)) continue;
      const { data, status } = query.state;
      if (!data || status === "error") return;
      if (!isLive(query)) {
        // Left meanwhile: read again when it is opened.
        query.invalidate();
        return;
      }
      if (!isBeyond(data, { id: wanted, conversationId, rootId })) {
        // Loaded by now, by this or by a fetch of the pages.
        if (job.wanted === wanted) job.wanted = null;
        continue;
      }
      job.wanted = null;
      const { fetches } = state;
      let next: ChatMessagePage;
      try {
        next = await getNewer({ conversationId, rootId }, newestOf(data));
      } catch {
        // The pages themselves tell whether it is gone or not readable now.
        await client.invalidateQueries({
          queryKey: query.queryKey,
          exact: true,
        });
        continue;
      }
      if (state.fetches !== fetches || !isIdle(query)) {
        // What that fetch brought, or will bring, counts.
        if (wanted > (job.wanted ?? "")) job.wanted = wanted;
        continue;
      }
      const messages = next.messages.filter(({ id }) => !state.gone.has(id));
      change(client, [query], (window) =>
        append(window, { ...next, messages })
      );
    }
  } finally {
    state.tails.delete(query);
  }
}

type SyncOptions = {
  /**
   * It is new: where it is loaded already nothing has to be read. Without,
   * it may have changed.
   */
  isNew?: boolean;
};

/**
 * Brings a message up to date wherever it is loaded, reading it only if it is
 * shown or belongs there; one that belongs at the end comes with all that is
 * missing before it. Conversations not on screen are marked to be read again
 * when they are opened. Never rejects.
 */
export function syncMessage(
  client: QueryClient,
  target: ChatTarget,
  { isNew = false }: SyncOptions = {}
): Promise<void> {
  const { jobs, reads } = stateOf(client);
  // One that began before the change does not count.
  if (!isNew) reads.delete(target.id);
  for (const query of windowsOf(client, target)) {
    if (!isLive(query)) query.invalidate();
  }
  const running = jobs.get(target.id);
  if (running) {
    if (!isNew) {
      running.isNew = false;
      running.again = true;
    }
    return running.done;
  }
  const job: Job = { again: false, isNew, done: Promise.resolve() };
  jobs.set(target.id, job);
  job.done = runJob(client, target, job);
  return job.done;
}

async function runJob(
  client: QueryClient,
  target: ChatTarget,
  job: Job
): Promise<void> {
  const state = stateOf(client);
  const { id } = target;
  const live = () => windowsOf(client, target).filter(isLive);
  const readable = (query: WindowQuery) =>
    query.state.data !== undefined && query.state.status !== "error";
  const isMissing = ({ state: { data } }: WindowQuery) =>
    data !== undefined && !has(data, id);
  try {
    do {
      job.again = false;
      await settle(client, live());
      const windows = live();
      // Somebody else who waited, for an older page, came first.
      if (!windows.every(isIdle)) {
        job.again = true;
        continue;
      }
      if (state.gone.has(id)) {
        change(client, windows, (window) => takeOut(window, id));
        break;
      }
      const atEnd = windows.filter(
        (query) =>
          readable(query) &&
          query.state.data !== undefined &&
          isBeyond(query.state.data, target)
      );
      if (atEnd.length > 0) {
        // A read under way may be from before the change.
        const isLate = atEnd.some((query) => state.tails.has(query));
        await Promise.all(
          atEnd.map((query) => syncTail(client, query, target))
        );
        if (isLate && !job.isNew) job.again = true;
      }
      const shown = windows.filter(
        (query) =>
          !atEnd.includes(query) &&
          readable(query) &&
          query.state.data !== undefined &&
          shows(query.state.data, target) &&
          (!job.isNew || isMissing(query))
      );
      if (shown.length === 0 || job.again) continue;
      if (!shown.every(isIdle)) {
        job.again = true;
        continue;
      }
      const { fetches } = state;
      let message: ChatMessage | null = null;
      let failure: unknown;
      try {
        message = await readMessage(client, id);
      } catch (error) {
        failure = error;
      }
      // A fetch of pages since then may have read it later than this, or
      // will overwrite what is written now.
      if (state.fetches !== fetches || !shown.every(isIdle)) {
        job.again = true;
      } else if (message) {
        if (!state.gone.has(id)) {
          change(client, shown, (window) => put(window, message));
        }
      } else {
        // Gone, not theirs to open any more, or not readable now: the pages
        // themselves tell, and keep the error if they cannot.
        if (isNotFound(failure)) {
          change(client, windows, (window) => takeOut(window, id));
        }
        if (!state.gone.has(id)) await refetchWindows(client, target);
      }
    } while (job.again || state.gone.has(id));
  } finally {
    state.jobs.delete(id);
  }
}

/**
 * Shows the message the user sent, and resolves once it does: a window that
 * could not be read is waited for as long as it is on screen, so the pending
 * copy does not go before.
 */
export async function showSent(
  client: QueryClient,
  message: ChatMessage
): Promise<void> {
  const unreadable = () =>
    windowsOf(client, message).some(
      (query) =>
        query.isActive() &&
        query.state.status === "error" &&
        !isNotFound(query.state.error) &&
        !(query.state.data && has(query.state.data, message.id))
    );
  await syncMessage(client, message, { isNew: true });
  while (unreadable()) {
    await new Promise<void>((resolve) => {
      const off = client.getQueryCache().subscribe(() => {
        if (unreadable()) return;
        off();
        resolve();
      });
    });
    await syncMessage(client, message, { isNew: true });
  }
}

/** Reads the loaded pages the message is in again. */
export async function refetchWindows(
  client: QueryClient,
  target: ChatTarget
): Promise<void> {
  await Promise.all(
    windowsOf(client, target).map(({ queryKey }) =>
      client.invalidateQueries({ queryKey, exact: true })
    )
  );
}

/** Takes a deleted message out, for good. */
export async function removeMessage(
  client: QueryClient,
  target: ChatTarget
): Promise<void> {
  const { gone } = stateOf(client);
  gone.add(target.id);
  forgetEditsOf(target.id);
  setDeleted(client, target.id);
  change(client, windowsOf(client, target).filter(isLive), (window) =>
    takeOut(window, target.id)
  );
  await Promise.all([
    // Once more after a fetch under way, which may bring it back.
    syncMessage(client, target),
    // Its own thread answers 404 now.
    target.rootId
      ? null
      : client.invalidateQueries({
          queryKey: chatThreadQuery(target.id).queryKey,
        }),
  ]);
}

/** The reply count and the latest repliers are on the root. */
export async function syncRoot(
  client: QueryClient,
  { conversationId, rootId }: ChatTarget
): Promise<void> {
  if (rootId) {
    await syncMessage(client, { id: rootId, conversationId, rootId: null });
  }
}

/** Whether the thread is among those loaded in the list of threads. */
function isListed(client: QueryClient, rootId: string): boolean {
  const list = client.getQueryData<InfiniteData<ChatThreadList>>(
    chatThreadsQuery().queryKey
  );
  return !!list?.pages.some((page) =>
    page.threads.some((thread) => thread.root.id === rootId)
  );
}

/**
 * Applies a live event to what is loaded. Resolves when the messages are up to
 * date; the lists follow on their own, a little later.
 */
export async function applyChatEvent(
  client: QueryClient,
  event: ChatEvent
): Promise<void> {
  const { conversationId, rootId, messageId, change, affectsUnread } = event;
  const { conversations, threads } = stateOf(client);
  if (!messageId) {
    conversations();
    // The channel's own marker counts for nothing in its threads; muting does.
    if (change !== "read" || rootId) threads();
    return;
  }
  // A direct one comes into the list with its first message, goes with its
  // last one and stands by its newest, whoever wrote it.
  const isMoved =
    event.direct &&
    (!summaryOf(client, conversationId) ||
      (!rootId && (change === "created" || change === "removed")));
  if (affectsUnread || isMoved) conversations();
  // A new message of the channel has no replies, and only threads with some
  // are listed. An edit can mention somebody, who follows the thread then.
  const startsNone = change === "created" && !rootId;
  if (!startsNone && (affectsUnread || isListed(client, rootId ?? messageId))) {
    threads();
  }
  const target = { id: messageId, conversationId, rootId };
  if (change !== "created" && change !== "removed") {
    void syncHit(client, messageId);
  }
  await Promise.all([
    change === "removed"
      ? removeMessage(client, target)
      : syncMessage(client, target, { isNew: change === "created" }),
    syncRoot(client, target),
  ]);
}

const CATCH_UP_SPREAD_MS = 1000;

/**
 * Reads again what events may have been missed for: the open conversation,
 * the open thread, the lists and what was searched for; everything else when it
 * is next opened.
 * `spread` when the stream connects, which a restarted server causes in all
 * browsers at once: each then waits a moment of its own.
 */
export async function catchUpChat(
  client: QueryClient,
  { spread = false }: { spread?: boolean } = {}
): Promise<void> {
  if (!spread) return client.invalidateQueries({ queryKey: ["chat"] });
  refreshLists(client);
  await new Promise((resolve) => {
    setTimeout(resolve, Math.random() * CATCH_UP_SPREAD_MS);
  });
  await client.invalidateQueries({
    predicate: (query) =>
      isWindow(query) ||
      (query.queryKey[0] === "chat" &&
        (query.queryKey[1] === "unlisted" || query.queryKey[1] === "search")),
  });
}
