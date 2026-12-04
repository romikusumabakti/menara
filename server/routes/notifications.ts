import { z } from "zod";
import { requireSession } from "@/lib/auth-session";
import { notificationHub } from "@/lib/notifications/hub";
import { uuidSchema } from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import {
  getUnreadNotificationCount,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from "@/server/services/notifications";
import { eventChannel, eventStream } from "@/server/sse";
import { json } from "@/server/validation";

const MAX_DURATION_MS = 10 * 60 * 1000;
const HEARTBEAT_MS = 25 * 1000;

export const notificationsRouter = sessionRouter()
  /**
   * The bell's live feed as SSE. Each frame only says "something changed for
   * you"; the client refetches the list and count through the API, which
   * applies the access rules. The stream ends after ten minutes and the
   * browser reconnects, which also makes it refetch, so a tab that slept
   * catches up the same way. The hub holds one Valkey subscriber for all
   * streams.
   */
  .get("/stream", async (c) => {
    const { user } = await requireSession();
    return eventStream(c, async (stream) => {
      let off = () => {};
      const channel = eventChannel(stream, {
        maxDurationMs: MAX_DURATION_MS,
        heartbeatMs: HEARTBEAT_MS,
        onClose: () => off(),
      });
      channel.write(": connected\n\n");
      off = notificationHub.subscribe(user.id, () =>
        channel.send("notification", {})
      );
      if (channel.closed) off();
      await channel.done;
    });
  })
  .get("/list-notifications", async (c) => c.json(await listNotifications()))
  .get("/get-unread-notification-count", async (c) =>
    c.json(await getUnreadNotificationCount())
  )
  .post(
    "/mark-notification-read",
    json(z.object({ id: uuidSchema })),
    async (c) => c.json(await markNotificationRead(c.req.valid("json").id))
  )
  .post("/mark-all-notifications-read", async (c) =>
    c.json(await markAllNotificationsRead())
  );
