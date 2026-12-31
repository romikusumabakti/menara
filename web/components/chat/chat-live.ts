import type { InfiniteData, Query, QueryClient } from "@tanstack/react-query";
import type {
  ChatEvent,
  ChatMessage,
  ChatMessagePage,
  ChatThreadList,
  ChatThreadPage,
} from "@/lib/chat/types";
import {
  chatConversationsQuery,
  chatMessagesKey,
  chatThreadQuery,
  chatThreadsQuery,
  getMessage,
} from "@/web/api/chat";
import { ApiError } from "@/web/api/client";

// Keeps the loaded chat data current. A live event only names what changed;
// the message is read through the API and put into the loaded pages.
//
// Three things can overlap: several events for one message, the answer to the
// user's own write, and a fetch of the pages themselves (a refetch, or an
// older page), which replaces the pages with what it read or found earlier.
// So there is one read at a time per message, and it is written only if no
// fetch of pages ran since it began; else it is read again.

/** One loaded channel or thread. */
type Window = InfiniteData<ChatMessagePage | ChatThreadPage>;
type WindowQuery = Query<Window>;

/** Which message, and so in which windows it belongs. */
export type ChatTarget = Pick<ChatMessage, "id" | "conversationId" | "rootId">;

type Job = { again: boolean; done: Promise<void> };

type LiveState = {
  jobs: Map<string, Job>;
  /** Messages known to be deleted. Ids are never used again. */
  gone: Set<string>;
  /** How many fetches of pages have started. */
  fetches: number;
  conversations: Refresh;
  threads: Refresh;
};

const states = new WeakMap<QueryClient, LiveState>();

function stateOf(client: QueryClient): LiveState {
  const known = states.get(client);
  if (known) return known;
  const state: LiveState = {
    jobs: new Map(),
    gone: new Set(),
    fetches: 0,
    conversations: createRefresh(client, chatConversationsQuery().queryKey),
    threads: createRefresh(client, chatThreadsQuery().queryKey),
  };
  states.set(client, state);
  client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || !isWindow(event.query)) return;
    if (event.action.type === "fetch") state.fetches++;
    // No longer theirs to open, or deleted: the list knows better.
    if (event.action.type === "error" && isNotFound(event.action.error)) {
      state.conversations("own");
    }
  });
  return state;
}

export function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

// The lists. One message in General reaches every open browser at the same
// moment, so the refetches are spread out and kept apart; what a person did
// themselves concerns only their own tabs and shows sooner.
const SETTLE_MS = 250;
const SPREAD_MS = 1500;
const MIN_GAP_MS = 2000;

type Refresh = (cause: "own" | "others") => void;

/** Refetches a list soon; every call is covered by a refetch after it. */
function createRefresh(client: QueryClient, queryKey: readonly string[]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  const refresh: Refresh = (cause) => {
    const now = Date.now();
    const at =
      cause === "own"
        ? now + SETTLE_MS
        : Math.max(
            now + SETTLE_MS + Math.random() * SPREAD_MS,
            last + MIN_GAP_MS
          );
    if (at >= due) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(() => {
      due = Number.POSITIVE_INFINITY;
      last = Date.now();
      void client.invalidateQueries({ queryKey });
    }, at - now);
  };
  return refresh;
}

/** The unread state changed through the user themselves, here or elsewhere. */
export function refreshChatLists(client: QueryClient): void {
  const { conversations, threads } = stateOf(client);
  conversations("own");
  threads("own");
}

/** Resolves once no request for the query is under way. */
export function untilIdle(
  client: QueryClient,
  query: Pick<Query, "queryHash" | "state">
): Promise<void> {
  if (query.state.fetchStatus === "idle") return Promise.resolve();
  return new Promise((resolve) => {
    const off = client.getQueryCache().subscribe((event) => {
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
    // One whose last refetch failed stays marked as such until it is read
    // again: writing to it would pass it off as current.
    if (!data || status === "error") continue;
    const next = edit(data);
    if (next !== data) client.setQueryData(query.queryKey, next);
  }
}

/** Waits for fetches under way, and reads again what could not be read. */
async function settle(
  client: QueryClient,
  windows: WindowQuery[]
): Promise<void> {
  await Promise.all(
    windows.map(async (query) => {
      await untilIdle(client, query);
      if (query.state.status === "error" && query.isActive()) {
        await client.refetchQueries({ queryKey: query.queryKey, exact: true });
      }
    })
  );
}

/**
 * Brings a message up to date wherever it is loaded, reading it only if it is
 * shown or belongs there. Conversations not on screen are marked to be read
 * again when they are opened. `sent` is the answer to the user's own send,
 * which can go in without a read. Never rejects.
 */
export function syncMessage(
  client: QueryClient,
  target: ChatTarget,
  sent?: ChatMessage
): Promise<void> {
  const { jobs } = stateOf(client);
  for (const query of windowsOf(client, target)) {
    if (!isLive(query)) query.invalidate();
  }
  const running = jobs.get(target.id);
  if (running) {
    // What was sent is in what that job reads: it runs because of its event.
    if (!sent) running.again = true;
    return running.done;
  }
  const job: Job = { again: false, done: Promise.resolve() };
  jobs.set(target.id, job);
  job.done = runJob(client, target, job, sent);
  return job.done;
}

async function runJob(
  client: QueryClient,
  target: ChatTarget,
  job: Job,
  sent: ChatMessage | undefined
): Promise<void> {
  const state = stateOf(client);
  const { id } = target;
  const live = () => windowsOf(client, target).filter(isLive);
  const missing = (query: WindowQuery) =>
    query.state.data !== undefined && !has(query.state.data, id);
  const insert = (message: ChatMessage) => {
    if (state.gone.has(id)) return;
    change(client, live().filter(missing), (window) => put(window, message));
  };
  try {
    const isQuiet = ({ state: { fetchStatus, status } }: WindowQuery) =>
      fetchStatus === "idle" && status !== "error";
    if (sent && live().every(isQuiet)) {
      // Only where it is missing: one already there was read later than this.
      insert(sent);
      return;
    }
    do {
      job.again = false;
      const windows = live();
      await settle(client, windows);
      if (state.gone.has(id)) {
        change(client, windows, (window) => takeOut(window, id));
        break;
      }
      const wanted = windows.some(
        ({ state: { data, status } }) =>
          data && status !== "error" && shows(data, target)
      );
      if (!wanted) continue;
      const { fetches } = state;
      let message: ChatMessage;
      try {
        message = await getMessage(id);
      } catch (error) {
        // Gone, not theirs to open any more, or not readable now: the pages
        // themselves tell, and keep the error if they cannot.
        if (isNotFound(error)) {
          change(client, windows, (window) => takeOut(window, id));
        } else if (sent) {
          insert(sent);
        }
        if (!state.gone.has(id)) await refetchWindows(client, target);
        return;
      }
      if (state.fetches !== fetches) job.again = true;
      else if (!state.gone.has(id)) {
        change(client, windows, (window) => put(window, message));
      }
    } while (job.again || state.gone.has(id));
  } finally {
    state.jobs.delete(id);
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
  { conversationId, rootId, messageId, change, affectsUnread }: ChatEvent
): Promise<void> {
  if (change === "read" || !messageId) {
    refreshChatLists(client);
    return;
  }
  const { conversations, threads } = stateOf(client);
  if (affectsUnread) conversations("others");
  if (affectsUnread || isListed(client, rootId ?? messageId)) {
    threads("others");
  }
  const target = { id: messageId, conversationId, rootId };
  await Promise.all([
    change === "removed"
      ? removeMessage(client, target)
      : syncMessage(client, target),
    syncRoot(client, target),
  ]);
}

/**
 * Reads again what events may have been missed for: the open conversation,
 * the open thread and the lists; everything else when it is next opened.
 * `spread` after a reconnect, which a restarted server causes in all browsers
 * at once: the conversation list then waits its turn.
 */
export async function catchUpChat(
  client: QueryClient,
  { spread = false }: { spread?: boolean } = {}
): Promise<void> {
  const list = chatConversationsQuery().queryKey[1];
  if (spread) stateOf(client).conversations("others");
  await client.invalidateQueries({
    queryKey: ["chat"],
    predicate: (query) => !spread || query.queryKey[1] !== list,
  });
}
