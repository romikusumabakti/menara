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
const MAX_REOPEN_MS = 60_000;
const ASK_LIMIT_MS = 10_000;

const isVisible = () => document.visibilityState === "visible";

/**
 * Why a stream ended for good is not told: the server may be away, or the
 * session over. Plain fetch, not the API client: nobody did anything here, so
 * an ended session must not take the page, and what is typed in it, away.
 */
async function askSession(): Promise<"signedIn" | "signedOut" | "unknown"> {
  try {
    const response = await fetch("/api/me", {
      signal: AbortSignal.timeout(ASK_LIMIT_MS),
    });
    if (!response.ok) return "unknown";
    return (await response.json()) === null ? "signedOut" : "signedIn";
  } catch {
    return "unknown";
  }
}

/**
 * Keeps the bell and team chat live: one EventSource per tab on the
 * notification stream. Every notification (or a reconnect, which covers a
 * sleeping laptop or the server's ten-minute cap) refetches the notification
 * queries. Messages carry no row, so a repeat or a missed one cannot
 * duplicate anything: the lists are replaced by what the API returns. Chat
 * events and what chat may have missed go to chat-live. A stream the browser
 * gave up on is opened again, for as long as somebody is signed in; after that
 * once the tab is used again. Renders nothing.
 */
export function NotificationsLive() {
  const queryClient = useQueryClient();

  React.useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reopenTimer: ReturnType<typeof setTimeout> | undefined;
    let reopenDelay = REOPEN_MS;
    let opened = false; // or tried to
    let isOver = false;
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
        if (opened) refresh();
        opened = true;
        // An open channel may well have, even before the first one.
        if (isVisible()) void catchUpChat(queryClient, { spread: true });
      });
      source.addEventListener("notification", refresh);
      source.addEventListener("chat", (message) => {
        // Coming back to the tab catches up in one go.
        if (!isVisible()) return;
        let event: ChatEvent;
        try {
          event = JSON.parse(message.data);
        } catch {
          return; // ignore malformed frame
        }
        void applyChatEvent(queryClient, event);
      });
      // Chat events were lost on their way here, whose the server cannot tell.
      source.addEventListener("resync", () => {
        if (isVisible()) void catchUpChat(queryClient, { spread: true });
      });
      source.addEventListener("error", () => {
        opened = true;
        if (source.readyState !== EventSource.CLOSED) return;
        reopenLater();
      });
    };
    const reopenLater = () => {
      clearTimeout(reopenTimer);
      const closed = es;
      reopenTimer = setTimeout(
        async () => {
          const session = await askSession();
          // Opened meanwhile, because the tab is used again.
          if (isOver || es !== closed) return;
          if (session === "signedIn") connect();
          if (session === "unknown") reopenLater();
        },
        reopenDelay * (0.5 + Math.random() / 2)
      );
      reopenDelay = Math.min(reopenDelay * 2, MAX_REOPEN_MS);
    };
    connect();

    // Somebody is there, or the network is back: no more waiting.
    const reopen = () => {
      if (es.readyState !== EventSource.CLOSED) return;
      clearTimeout(reopenTimer);
      reopenDelay = REOPEN_MS;
      connect();
    };
    const onVisible = () => {
      if (!isVisible()) return;
      void catchUpChat(queryClient);
      reopen();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", reopen);
    // A tab beside another window is visible all the time.
    window.addEventListener("focus", reopen);

    return () => {
      isOver = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", reopen);
      window.removeEventListener("focus", reopen);
      clearTimeout(timer);
      clearTimeout(reopenTimer);
      es.close();
    };
  }, [queryClient]);

  return null;
}
