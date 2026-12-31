import { useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { markChatRead } from "./chat-actions";

/** Scrolling through a stretch marks its end once, not every message. */
const SETTLE_MS = 300;

/**
 * Marks the channel read up to a message, told as often as one likes: only a
 * newer one than before is sent. A failure costs nothing but the mark; the
 * next change on screen tries again.
 */
export function useMarkRead(
  conversationId: string,
  lastReadId: string | null,
  enabled: boolean
): (messageId: string) => void {
  const client = useQueryClient();
  const wanted = React.useRef(lastReadId ?? "");
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  React.useEffect(() => () => clearTimeout(timer.current), []);
  return React.useCallback(
    (messageId) => {
      if (!enabled || messageId <= wanted.current) return;
      const before = wanted.current;
      wanted.current = messageId;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        markChatRead(client, conversationId, messageId).catch(() => {
          if (wanted.current === messageId) wanted.current = before;
        });
      }, SETTLE_MS);
    },
    [client, conversationId, enabled]
  );
}
