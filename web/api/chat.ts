import {
  type InfiniteData,
  infiniteQueryOptions,
  type QueryFunctionContext,
  type QueryKey,
  queryOptions,
} from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import type {
  ChatFile,
  ChatMessage,
  ChatMessagePage,
  ChatThreadPage,
} from "@/lib/chat/types";
import type { ChatSearchAddress } from "@/lib/nav-path";
import { ApiError, api, NO_REFETCH, type PostJson } from "@/web/api/client";
import { postWithProgress } from "@/web/api/upload";

// Team chat. Every call returns plain data, so a refusal rejects with an
// ApiError (rule 2 of web/api/client.ts's error contract). Every write is
// NO_REFETCH: it changes nothing outside chat. Components do not call the
// writes here but those of web/components/chat (chat-actions,
// use-send-message), which also bring chat's own data up to date.

const routes = api.api.chat;
type Body<K extends keyof typeof routes> = PostJson<typeof routes, K>;

const PAGE_SIZE = 50;
/** The most one request may ask for (server/routes/chat.ts). */
const MAX_PAGE_SIZE = 100;
/** Before every message. */
const BEFORE_ALL = "00000000-0000-0000-0000-000000000000";

/** Where a page starts; empty for the newest messages. */
export type ChatCursor = { before?: string; after?: string; around?: string };

// Chat stays current through live events, and `catchUpChat` covers what those
// can miss, a return to the tab included.
const LIVE = {
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

/** The start of the key of the messages in a channel, `around` or not. */
export const chatMessagesKey = (conversationId: string) =>
  ["chat", "messages", conversationId] as const;

export const chatConversationsQuery = () =>
  queryOptions({
    queryKey: ["chat", "conversations"],
    queryFn: () => parseResponse(routes["list-conversations"].$get()),
    ...LIVE,
  });

/**
 * A channel's messages, oldest first: the newest ones, or those around a
 * message or read position. The previous page is older, the next one newer.
 */
export const chatMessagesQuery = (conversationId: string, around?: string) =>
  infiniteQueryOptions({
    queryKey: [...chatMessagesKey(conversationId), around ?? null],
    queryFn: (context) =>
      readWindow(context, (cursor, limit) =>
        readMessages(conversationId, cursor, limit, context.signal)
      ),
    initialPageParam: (around ? { around } : {}) as ChatCursor,
    getPreviousPageParam: (_, pages) => olderCursor(pages),
    getNextPageParam: (_, pages) => newerCursor(pages),
    ...LIVE,
  });

/**
 * A thread's replies, the newest first loaded; every page also carries the
 * root. 404 once the thread is gone.
 */
export const chatThreadQuery = (rootId: string) =>
  infiniteQueryOptions({
    queryKey: ["chat", "thread", rootId],
    queryFn: (context) =>
      readWindow(context, (cursor, limit) =>
        readThread(rootId, cursor, limit, context.signal)
      ),
    initialPageParam: {} as ChatCursor,
    getPreviousPageParam: (_, pages) => olderCursor(pages),
    getNextPageParam: (_, pages) => newerCursor(pages),
    ...LIVE,
  });

/** What list-threads takes as `before`: its own `next`. */
type ThreadsCursor = `${"unread" | "read"}.${string}`;

/** The threads the user follows, unread ones first. */
export const chatThreadsQuery = () =>
  infiniteQueryOptions({
    queryKey: ["chat", "threads"],
    queryFn: ({ pageParam }) =>
      parseResponse(
        routes["list-threads"].$get({
          query: pageParam ? { before: pageParam } : {},
        })
      ),
    initialPageParam: null as ThreadsCursor | null,
    getNextPageParam: (page) => page.next as ThreadsCursor | null,
    ...LIVE,
  });

/**
 * The channel messages that name the issue, newest first. Live events do not
 * say which issue a message names, so it is read again like any other page.
 * The issue's loader waits for it, so a failure is not tried again.
 */
export const chatDiscussionsQuery = (issueId: string) =>
  infiniteQueryOptions({
    queryKey: ["chat", "discussions", issueId],
    queryFn: ({ pageParam, signal }) =>
      parseResponse(
        routes["list-issue-discussions"].$get(
          { query: { issueId, before: pageParam ?? undefined } },
          limited(signal)
        )
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next,
    retry: false,
  });

/** The start of the key of every search. */
export const chatSearchesKey = ["chat", "search"] as const;

/**
 * The messages with all the words of `q`, newest first. The next search of a
 * person waits for the one before, so one that nobody looks at any more is
 * given up, and a refused or failed one is asked again only by hand.
 */
export const chatSearchQuery = ({
  q,
  conversationId,
  authorId,
}: ChatSearchAddress) =>
  infiniteQueryOptions({
    queryKey: [...chatSearchesKey, q, conversationId, authorId],
    queryFn: ({ pageParam, signal }) =>
      parseResponse(
        routes.search.$get(
          {
            query: {
              q,
              conversationId: conversationId ?? undefined,
              authorId: authorId ?? undefined,
              before: pageParam ?? undefined,
            },
          },
          limited(signal)
        )
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next,
    retry: false,
    ...LIVE,
  });

/** Who may open the conversation, for the mention list. */
export const chatPeopleQuery = (conversationId: string) =>
  queryOptions({
    queryKey: ["chat", "people", conversationId],
    queryFn: () =>
      parseResponse(routes["list-people"].$get({ query: { conversationId } })),
  });

/**
 * Who is in an open conversation that is not in the list: a direct one
 * without messages. The list is read along with them and tells, so a channel
 * somebody just got into is never taken for one: it is "listed" then. "closed"
 * for one that does not exist, or not for this person: an answer like the
 * others, which stays while it is asked for again.
 */
export const chatUnlistedQuery = (conversationId: string) =>
  queryOptions({
    queryKey: ["chat", "unlisted", conversationId],
    queryFn: async ({ client }) => {
      const [conversations, people] = await Promise.all([
        parseResponse(routes["list-conversations"].$get()),
        parseResponse(
          routes["list-people"].$get({ query: { conversationId } })
        ).catch((error) => {
          if (error instanceof ApiError && error.status === 404) {
            return "closed" as const;
          }
          throw error;
        }),
      ]);
      if (!conversations.some(({ id }) => id === conversationId)) return people;
      client.setQueryData(chatConversationsQuery().queryKey, conversations);
      return "listed" as const;
    },
    // Asked anew each time: it may have been listed in between.
    staleTime: 0,
    ...LIVE,
  });

/** Everybody else with an active account, to start a conversation with. */
export const chatCandidatesQuery = () =>
  queryOptions({
    queryKey: ["chat", "candidates"],
    queryFn: () => parseResponse(routes["list-candidates"].$get()),
  });

// A connection that died without a word would leave a message "sending", a
// dialog waiting or an editor open for minutes, and would hold up everything
// that waits for the pages to be read. Giving up is safe: a retry of a message
// with the same nonce never posts twice, and the rest can be repeated.
const TIMEOUT_MS = 30_000;
const limited = (signal?: AbortSignal) => {
  const limit = AbortSignal.timeout(TIMEOUT_MS);
  return {
    init: { signal: signal ? AbortSignal.any([signal, limit]) : limit },
  };
};
const writing = () => ({ ...NO_REFETCH, ...limited() });

async function readMessages(
  conversationId: string,
  cursor: ChatCursor,
  limit: number,
  signal?: AbortSignal
): Promise<ChatMessagePage> {
  return parseResponse(
    routes["get-messages"].$get(
      { query: { conversationId, ...cursor, limit: String(limit) } },
      limited(signal)
    )
  );
}

async function readThread(
  rootId: string,
  { before, after }: ChatCursor,
  limit: number,
  signal?: AbortSignal
): Promise<ChatThreadPage> {
  return parseResponse(
    routes["get-thread"].$get(
      { query: { rootId, before, after, limit: String(limit) } },
      limited(signal)
    )
  );
}

/**
 * What came after this message in the channel, or in the thread with `rootId`,
 * as much as one request brings; from the start without `after`.
 */
export function getNewer(
  { conversationId, rootId }: Pick<ChatMessage, "conversationId" | "rootId">,
  after: string | undefined
): Promise<ChatMessagePage> {
  const cursor = { after: after ?? BEFORE_ALL };
  return rootId
    ? readThread(rootId, cursor, MAX_PAGE_SIZE)
    : readMessages(conversationId, cursor, MAX_PAGE_SIZE);
}

export async function getMessage(id: string): Promise<ChatMessage> {
  return parseResponse(
    routes["get-message"].$get({ query: { id } }, limited())
  );
}

export async function sendMessage(
  input: Body<"send-message">
): Promise<ChatMessage> {
  return parseResponse(
    routes["send-message"].$post({ json: input }, writing())
  );
}

/** Where a file is downloaded; whoever may open its message may. */
export const chatFileUrl = (id: string) => `/api/chat-files/${id}`;

/** Its image as it is shown in a message, at most 1600 pixels wide. */
export const chatFilePreviewUrl = (id: string) =>
  `${chatFileUrl(id)}?preview=1`;

/**
 * Stores a file for a message that is being written in the conversation; it is
 * sent by its id. Rejects as `postWithProgress` does.
 */
export function uploadChatFile(
  conversationId: string,
  file: File,
  options: { onProgress: (fraction: number) => void; signal: AbortSignal }
): Promise<ChatFile> {
  return postWithProgress(
    `/api/chat-files?${new URLSearchParams({ conversationId })}`,
    file,
    {
      ...options,
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        // Half a character cannot be encoded.
        "X-File-Name": encodeURIComponent(file.name.toWellFormed()),
      },
    }
  );
}

/** Removes one's own file that no message carries yet. */
export async function deleteChatFile(id: string) {
  return parseResponse(
    api.api["chat-files"][":id"].$delete({ param: { id } }, writing())
  );
}

/**
 * The direct conversation with exactly these others, a new one if there is
 * none. It is in nobody's list before its first message.
 */
export async function startDirect(userIds: string[]): Promise<{ id: string }> {
  return parseResponse(
    routes["start-direct"].$post({ json: { userIds } }, writing())
  );
}

export async function editMessage(
  input: Body<"edit-message">
): Promise<ChatMessage> {
  return parseResponse(
    routes["edit-message"].$post({ json: input }, writing())
  );
}

/** `removed` is false when it stays as a deleted message for its replies. */
export async function deleteMessage(id: string) {
  return parseResponse(
    routes["delete-message"].$post({ json: { id } }, writing())
  );
}

export async function addReaction(input: Body<"add-reaction">) {
  return parseResponse(
    routes["add-reaction"].$post({ json: input }, writing())
  );
}

export async function removeReaction(input: Body<"remove-reaction">) {
  return parseResponse(
    routes["remove-reaction"].$post({ json: input }, writing())
  );
}

export async function markRead(input: Body<"mark-read">) {
  return parseResponse(routes["mark-read"].$post({ json: input }, writing()));
}

export async function markThreadRead(input: Body<"mark-thread-read">) {
  return parseResponse(
    routes["mark-thread-read"].$post({ json: input }, writing())
  );
}

export async function setMuted(input: Body<"set-muted">) {
  return parseResponse(routes["set-muted"].$post({ json: input }, writing()));
}

// The loaded pages are one window without gaps: each page starts where the
// one before it ends.

function olderCursor(pages: ChatMessagePage[]): ChatCursor | undefined {
  const first = pages.flatMap((page) => page.messages)[0];
  return pages[0]?.hasOlder && first ? { before: first.id } : undefined;
}

function newerCursor(pages: ChatMessagePage[]): ChatCursor | undefined {
  const last = pages.flatMap((page) => page.messages).at(-1);
  return pages.at(-1)?.hasNewer && last ? { after: last.id } : undefined;
}

type Read<P> = (cursor: ChatCursor, limit: number) => Promise<P>;

/**
 * One page. A refetch reads again what the page covers now instead of its
 * first request: live events have changed its size since, and the newest 50
 * may be others by now, so the messages on screen would go.
 */
async function readWindow<P extends ChatMessagePage>(
  {
    client,
    queryKey,
    pageParam,
  }: Pick<
    QueryFunctionContext<QueryKey, ChatCursor>,
    "client" | "queryKey" | "pageParam"
  >,
  read: Read<P>
): Promise<P> {
  const state = client.getQueryState<InfiniteData<P, ChatCursor>>(queryKey);
  const loaded = state?.fetchMeta?.fetchMore ? undefined : state?.data;
  const first = loaded?.pages.flatMap((page) => page.messages)[0];
  if (!(loaded && first)) return read(pageParam, PAGE_SIZE);

  // The first page keeps its cursor in the cache; the later ones get theirs
  // from the page just read.
  const after =
    pageParam === loaded.pageParams[0] ? justBefore(first.id) : pageParam.after;
  const index = loaded.pages.findIndex((page) => {
    const last = page.messages.at(-1);
    return last !== undefined && after !== undefined && last.id > after;
  });
  const until = loaded.pages[index]?.messages.at(-1)?.id;
  if (!(after && until)) return read(pageParam, PAGE_SIZE);
  const atEnd =
    loaded.pages.slice(index + 1).every((page) => !page.messages.length) &&
    !loaded.pages.at(-1)?.hasNewer;
  return readAgain(read, after, until, atEnd);
}

/**
 * The messages after `after` up to `until`. When the window reached the end
 * of the conversation, also what came since, but no more than one request's
 * worth: a long absence leaves `hasNewer` rather than a gap.
 */
async function readAgain<P extends ChatMessagePage>(
  read: Read<P>,
  after: string,
  until: string,
  atEnd: boolean
): Promise<P> {
  const first = await read({ after }, MAX_PAGE_SIZE);
  let page = first;
  let messages = first.messages;
  for (;;) {
    const last = messages.at(-1);
    if (!(page.hasNewer && last)) break;
    if (last.id > until || (last.id === until && !atEnd)) break;
    page = await read({ after: last.id }, MAX_PAGE_SIZE);
    messages = [...messages, ...page.messages];
  }
  const covered = messages.filter((message) => message.id <= until);
  // With everything it covered deleted, the page takes what follows, so the
  // next one still has a message to start from.
  const cut = !atEnd && covered.length > 0 && covered.length < messages.length;
  return {
    ...page,
    messages: cut ? covered : messages,
    hasOlder: first.hasOlder,
    hasNewer: cut || page.hasNewer,
  };
}

/** The id right before this one in the order of ids; it names no message. */
function justBefore(id: string): string {
  const hex = (BigInt(`0x${id.replaceAll("-", "")}`) - 1n)
    .toString(16)
    .padStart(32, "0");
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}
