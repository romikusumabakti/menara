import {
  hashKey,
  type InfiniteData,
  type Query,
  type UseInfiniteQueryResult,
  useInfiniteQuery,
  useQueryClient,
} from "@tanstack/react-query";
import * as React from "react";
import type {
  ChatMessage,
  ChatMessagePage,
  ChatThreadPage,
} from "@/lib/chat/types";
import { chatMessagesQuery, chatThreadQuery } from "@/web/api/chat";
import { isNotFound, untilIdle } from "./chat-live";

/** The loaded stretch of a channel or thread, without gaps. */
export type ChatWindow = {
  /** Oldest first. */
  messages: ChatMessage[];
  hasOlder: boolean;
  /** False when the newest message is loaded; new ones then appear here. */
  hasNewer: boolean;
  /** Nothing is loaded yet. */
  isPending: boolean;
  /** A request is under way, also one that reads again what is loaded. */
  isFetching: boolean;
  /**
   * It does not exist, or not for this person any more. There are no
   * messages then, also if some were loaded before.
   */
  notFound: boolean;
  /** The last request failed, also with messages loaded; `retry` it. */
  error: Error | null;
  retry: () => void;
  /**
   * Safe to call at any time, also repeatedly; the function is stable.
   * Resolves when the page is in or the request failed.
   */
  loadOlder: () => Promise<void>;
  loadNewer: () => Promise<void>;
  isLoadingOlder: boolean;
  isLoadingNewer: boolean;
};

export type ChatThreadWindow = ChatWindow & {
  root: ChatMessage | null;
  /** How far the user read the thread at the last request. */
  lastReadId: string | null;
};

/** A channel at its end, or around a message or read position. */
export function useChatMessages(
  conversationId: string,
  around?: string
): ChatWindow {
  const options = chatMessagesQuery(conversationId, around);
  return useWindow(useInfiniteQuery(options), options.queryKey);
}

export function useChatThread(rootId: string): ChatThreadWindow {
  const options = chatThreadQuery(rootId);
  const query = useInfiniteQuery(options);
  const page = query.data?.pages.at(-1);
  return {
    ...useWindow<ChatThreadPage>(query, options.queryKey),
    root: isNotFound(query.error) ? null : (page?.root ?? null),
    lastReadId: page?.lastReadId ?? null,
  };
}

const NONE: ChatMessage[] = [];

const hasFailed = (query: Query) => query.state.status === "error";

/** The outermost loaded message, if there are more beyond it. */
function edgeOf(data: unknown, edge: "older" | "newer"): string | undefined {
  const { pages } = (data ?? { pages: [] }) as InfiniteData<ChatMessagePage>;
  const messages = pages.flatMap((page) => page.messages);
  if (edge === "older") return pages[0]?.hasOlder ? messages[0]?.id : undefined;
  return pages.at(-1)?.hasNewer ? messages.at(-1)?.id : undefined;
}

function useWindow<P extends ChatMessagePage>(
  query: UseInfiniteQueryResult<InfiniteData<P>>,
  queryKey: readonly unknown[]
): ChatWindow {
  const client = useQueryClient();
  const { data, error, fetchPreviousPage, fetchNextPage, refetch } = query;
  const notFound = isNotFound(error);
  const messages = React.useMemo(
    () => data?.pages.flatMap((page) => page.messages) ?? [],
    [data]
  );

  const queryHash = hashKey(queryKey);
  const shown = React.useRef(queryHash);
  React.useEffect(() => {
    shown.current = queryHash;
  }, [queryHash]);
  /** The loads under way, by window and edge. */
  const loads = React.useRef(new Map<string, Promise<void>>());

  // One request at a time: loading a page while the window is being refetched
  // would cancel the refetch, and what it was about to bring in would stay
  // missing. Asked again for the same edge, it is the same load.
  const load = React.useCallback(
    (edge: "older" | "newer") => {
      const key = `${queryHash} ${edge}`;
      const running = loads.current.get(key);
      if (running) return running;
      const run = async () => {
        const cache = client.getQueryCache();
        const query = cache.get(queryHash);
        const isShown = () =>
          shown.current === queryHash && cache.get(queryHash) === query;
        while (query && isShown()) {
          await untilIdle(client, query);
          if (query.state.fetchStatus !== "idle") continue;
          if (hasFailed(query)) {
            // A page more would pass off as current what could not be read.
            await client.refetchQueries({
              queryKey: query.queryKey,
              exact: true,
            });
            if (hasFailed(query)) return;
            continue;
          }
          const from = edgeOf(query.state.data, edge);
          if (!(from && isShown())) return;
          await (edge === "older" ? fetchPreviousPage : fetchNextPage)({
            cancelRefetch: false,
          });
          // Unchanged when a refetch came in between: once more.
          if (edgeOf(query.state.data, edge) !== from) return;
          if (hasFailed(query)) return;
        }
      };
      const promise = run()
        .catch(() => undefined)
        .finally(() => loads.current.delete(key));
      loads.current.set(key, promise);
      return promise;
    },
    [client, queryHash, fetchPreviousPage, fetchNextPage]
  );
  const loadOlder = React.useCallback(() => load("older"), [load]);
  const loadNewer = React.useCallback(() => load("newer"), [load]);
  const retry = React.useCallback(() => void refetch(), [refetch]);

  return {
    messages: notFound ? NONE : messages,
    hasOlder: query.hasPreviousPage,
    hasNewer: query.hasNextPage,
    isPending: query.isPending,
    isFetching: query.isFetching,
    notFound,
    error,
    retry,
    loadOlder,
    loadNewer,
    isLoadingOlder: query.isFetchingPreviousPage,
    isLoadingNewer: query.isFetchingNextPage,
  };
}
