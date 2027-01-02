import * as React from "react";
import { type ChatSearchAddress, chatHref } from "@/lib/nav-path";

/** The search beside what is open on the chat page; null without one. */
export const ChatSearchContext = React.createContext<ChatSearchAddress | null>(
  null
);

/**
 * chatHref for what is opened from the page itself: what was found stays, also
 * when a narrow page goes back to it.
 */
export function useChatHref(): typeof chatHref {
  const search = React.use(ChatSearchContext);
  return (conversationId, place) =>
    chatHref(conversationId, { search, ...place });
}
