import type { QueryClient } from "@tanstack/react-query";
import * as React from "react";
import type { ChatNotice } from "@/lib/chat/types";
import { showUnread } from "./chat-live";

type Place = Pick<ChatNotice, "rootId"> & { conversationId: string };

const pages = new Set<(place: Place) => void>();

/**
 * Something unread waits at this place, which a link is about to open: have it
 * open there, at the first unread message. A page that shows the place already
 * goes there too, which the link alone does not do.
 */
export function openAtUnread(client: QueryClient, place: Place): void {
  // A thread reads its own marker when it opens.
  if (!place.rootId) showUnread(client, place.conversationId);
  for (const reopen of pages) reopen(place);
}

/** How often what the page shows was asked for again; part of its key. */
export function useReopened(
  conversationId: string | null,
  threadId: string | null
): { channel: number; thread: number } {
  const [count, setCount] = React.useState({ channel: 0, thread: 0 });
  React.useEffect(() => {
    const reopen = (place: Place) => {
      if (place.conversationId !== conversationId) return;
      if (!place.rootId) {
        setCount((now) => ({ ...now, channel: now.channel + 1 }));
      } else if (place.rootId === threadId) {
        setCount((now) => ({ ...now, thread: now.thread + 1 }));
      }
    };
    pages.add(reopen);
    return () => {
      pages.delete(reopen);
    };
  }, [conversationId, threadId]);
  return count;
}
