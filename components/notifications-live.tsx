import { useQueryClient } from "@tanstack/react-query";
import * as React from "react";

const STREAM_URL = "/api/notifications/stream";
// A bulk change publishes one message per recipient row; wait for the burst
// to settle so it costs one refetch.
const SETTLE_MS = 250;

/**
 * Keeps the bell live: one EventSource on the notification stream, and every
 * message (or a reconnect, which covers a sleeping laptop or the server's
 * ten-minute cap) refetches the notification queries. Messages carry no row,
 * so a repeat or a missed one cannot duplicate anything: the lists are
 * replaced by what the API returns. Renders nothing.
 */
export function NotificationsLive() {
  const queryClient = useQueryClient();

  React.useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let opened = false;

    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ["notifications"] });
      }, SETTLE_MS);
    };

    const es = new EventSource(STREAM_URL);
    es.addEventListener("open", () => {
      // The shell loaded the data just before connecting; only a reconnect
      // can have missed something.
      if (opened) refresh();
      opened = true;
    });
    es.addEventListener("notification", refresh);

    return () => {
      clearTimeout(timer);
      es.close();
    };
  }, [queryClient]);

  return null;
}
