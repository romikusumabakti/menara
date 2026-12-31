import { useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import type { ChatEvent } from "@/lib/chat/types";
import { applyChatEvent, catchUpChat } from "@/web/components/chat/chat-live";

const STREAM_URL = "/api/notifications/stream";
// A bulk change publishes one message per recipient row; wait for the burst
// to settle so it costs one refetch.
const SETTLE_MS = 250;
// A server that is restarting answers with an error page, after which the
// browser does not reconnect by itself.
const REOPEN_MS = 10_000;
const MAX_REOPEN_MS = 5 * 60_000;

/**
 * Keeps the bell and team chat live: one EventSource per tab on the
 * notification stream. Every notification (or a reconnect, which covers a
 * sleeping laptop or the server's ten-minute cap) refetches the notification
 * queries. Messages carry no row, so a repeat or a missed one cannot
 * duplicate anything: the lists are replaced by what the API returns. Chat
 * events and what chat may have missed go to chat-live. Renders nothing.
 */
export function NotificationsLive() {
  const queryClient = useQueryClient();

  React.useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reopenTimer: ReturnType<typeof setTimeout> | undefined;
    let reopenDelay = REOPEN_MS;
    let opened = false; // or tried to
    let es: EventSource;

    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ["notifications"] });
      }, SETTLE_MS);
    };

    const connect = () => {
      const source = new EventSource(STREAM_URL);
      es = source;
      source.addEventListener("open", () => {
        reopenDelay = REOPEN_MS;
        // The shell loaded the data just before connecting; only a reconnect
        // or a late first connection can have missed something.
        if (opened) {
          refresh();
          void catchUpChat(queryClient, { spread: true });
        }
        opened = true;
      });
      source.addEventListener("notification", refresh);
      source.addEventListener("chat", (message) => {
        let event: ChatEvent;
        try {
          event = JSON.parse(message.data);
        } catch {
          return; // ignore malformed frame
        }
        void applyChatEvent(queryClient, event);
      });
      source.addEventListener("error", () => {
        opened = true;
        if (source.readyState !== EventSource.CLOSED) return;
        clearTimeout(reopenTimer);
        reopenTimer = setTimeout(connect, reopenDelay * (1 + Math.random()));
        reopenDelay = Math.min(reopenDelay * 2, MAX_REOPEN_MS);
      });
    };
    connect();

    // A hidden tab may have been frozen, its stream with it.
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void catchUpChat(queryClient);
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      clearTimeout(timer);
      clearTimeout(reopenTimer);
      es.close();
    };
  }, [queryClient]);

  return null;
}
