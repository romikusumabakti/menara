import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import * as React from "react";

/** Scrolling through a stretch marks its end once, not every message. */
const SETTLE_MS = 300;

/**
 * Marks a channel or thread read up to a message (`mark`: markChatRead,
 * markChatThreadRead), told as often as one likes: only a newer one than
 * before is sent. A failure costs nothing but the mark; the next change on
 * screen tries again.
 */
export function useMarkRead(
  mark: (client: QueryClient, id: string, messageId: string) => Promise<void>,
  id: string,
  lastReadId: string | null,
  enabled: boolean
): (messageId: string) => void {
  const client = useQueryClient();
  const wanted = React.useRef("");
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  React.useEffect(() => () => clearTimeout(timer.current), []);
  return React.useCallback(
    (messageId) => {
      if (!enabled || messageId <= wanted.current) return;
      if (lastReadId !== null && messageId <= lastReadId) return;
      const before = wanted.current;
      wanted.current = messageId;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        mark(client, id, messageId).catch(() => {
          if (wanted.current === messageId) wanted.current = before;
        });
      }, SETTLE_MS);
    },
    [client, mark, id, lastReadId, enabled]
  );
}
