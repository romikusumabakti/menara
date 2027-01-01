import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import * as React from "react";

/** Scrolling through a stretch marks its end once, not every message. */
const SETTLE_MS = 300;

/**
 * Marks a channel or thread read up to a message (`mark`: markChatRead,
 * markChatThreadRead), told as often as one likes: only a newer one than
 * before is sent. A failure costs nothing but the mark; the next change on
 * screen tries again. `onMarking` hears of the message from when it is decided
 * on, and null once that is over, whatever came of it.
 */
export function useMarkRead(
  mark: (client: QueryClient, id: string, messageId: string) => Promise<void>,
  id: string,
  lastReadId: string | null,
  enabled: boolean,
  onMarking?: (
    client: QueryClient,
    id: string,
    messageId: string | null
  ) => void
): (messageId: string) => void {
  const client = useQueryClient();
  const wanted = React.useRef("");
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  React.useEffect(
    () => () => {
      if (timer.current === undefined) return;
      clearTimeout(timer.current);
      timer.current = undefined;
      onMarking?.(client, id, null);
    },
    [client, id, onMarking]
  );
  return React.useCallback(
    (messageId) => {
      if (!enabled || messageId <= wanted.current) return;
      if (lastReadId !== null && messageId <= lastReadId) return;
      const before = wanted.current;
      wanted.current = messageId;
      onMarking?.(client, id, messageId);
      clearTimeout(timer.current);
      timer.current = setTimeout(async () => {
        timer.current = undefined;
        const isLast = () => wanted.current === messageId;
        try {
          await mark(client, id, messageId);
          if (isLast()) onMarking?.(client, id, null);
        } catch {
          if (!isLast()) return;
          onMarking?.(client, id, null);
          wanted.current = before;
        }
      }, SETTLE_MS);
    },
    [client, mark, id, lastReadId, enabled, onMarking]
  );
}
