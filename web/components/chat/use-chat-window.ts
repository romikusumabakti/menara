import {
  hashKey,
  type InfiniteData,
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
  /**
   * It does not exist, or not for this person any more. Check it before the
   * messages: those loaded earlier are still there.
   */
  notFound: boolean;
  /** The last request failed, also with messages loaded; `retry` it. */
  error: Error | null;
  retry: () => void;
  /** Safe to call at any time, also repeatedly; the function is stable. */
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
    root: page?.root ?? null,
    lastReadId: page?.lastReadId ?? null,
  };
}

function useWindow<P extends ChatMessagePage>(
  query: UseInfiniteQueryResult<InfiniteData<P>>,
  queryKey: readonly unknown[]
): ChatWindow {
  const client = useQueryClient();
  const { data, error, fetchPreviousPage, fetchNextPage, refetch } = query;
  const messages = React.useMemo(
    () => data?.pages.flatMap((page) => page.messages) ?? [],
    [data]
  );

  // Loading a page while the window is being refetched would cancel the
  // refetch, and what it was about to bring in would stay missing.
  const queryHash = hashKey(queryKey);
  const load = React.useCallback(
    async (fetchPage: typeof fetchPreviousPage) => {
      const current = client.getQueryCache().get(queryHash);
      if (!current) return;
      const { fetchStatus, fetchMeta } = current.state;
      if (fetchStatus !== "idle" && fetchMeta?.fetchMore) return;
      await untilIdle(client, current);
      await fetchPage({ cancelRefetch: false });
    },
    [client, queryHash]
  );
  const loadOlder = React.useCallback(
    () => load(fetchPreviousPage),
    [load, fetchPreviousPage]
  );
  const loadNewer = React.useCallback(
    () => load(fetchNextPage),
    [load, fetchNextPage]
  );
  const retry = React.useCallback(() => void refetch(), [refetch]);

  return {
    messages,
    hasOlder: query.hasPreviousPage,
    hasNewer: query.hasNextPage,
    isPending: query.isPending,
    notFound: isNotFound(error),
    error,
    retry,
    loadOlder,
    loadNewer,
    isLoadingOlder: query.isFetchingPreviousPage,
    isLoadingNewer: query.isFetchingNextPage,
  };
}
