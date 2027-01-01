import { ECDH } from "node:crypto";
import { z } from "zod";
import { requireSession } from "@/lib/auth-session";
import { NOTIFICATION_KINDS, type NotificationKind } from "@/lib/db/schema";
import { notificationHub } from "@/lib/notifications/hub";
import { getVapidKeys } from "@/lib/push/vapid";
import { uuidSchema } from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import {
  getNotificationPreferences,
  getUnreadNotificationCount,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  setNotificationPreferences,
} from "@/server/services/notifications";
import {
  removeDeviceSubscription,
  saveDeviceSubscription,
  sendTestPush,
} from "@/server/services/push-devices";
import { eventChannel, eventStream } from "@/server/sse";
import { json } from "@/server/validation";

const MAX_DURATION_MS = 10 * 60 * 1000;
const HEARTBEAT_MS = 25 * 1000;

// What a browser's PushSubscription.toJSON() holds. The endpoint's push
// service is checked by the service (a coded refusal); the keys are checked
// here: an uncompressed P-256 point and a 16-byte secret, base64url.
const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;
const base64urlBytes = (length: number) =>
  z
    .string()
    .max(256)
    .regex(BASE64URL)
    .refine((value) => Buffer.from(value, "base64url").length === length);
const p256Point = base64urlBytes(65).refine((value) => {
  try {
    // Throws unless the bytes are a point on the curve.
    ECDH.convertKey(
      Buffer.from(value, "base64url"),
      "prime256v1",
      undefined,
      undefined,
      "uncompressed"
    );
    return true;
  } catch {
    return false;
  }
});
const endpointSchema = z.string().min(1).max(2048);
const subscriptionSchema = z.object({
  endpoint: endpointSchema,
  keys: z.object({ p256dh: p256Point, auth: base64urlBytes(16) }),
  // `refresh`: the re-send on app load, which never moves an endpoint to
  // another account; Enable sends `enable` (the default).
  mode: z.enum(["enable", "refresh"]).optional(),
});
// A change to some kinds' push choice; at least one kind, booleans only.
const preferencesSchema = z.object({
  push: z
    .strictObject(
      Object.fromEntries(
        NOTIFICATION_KINDS.map((kind) => [kind, z.boolean().optional()])
      ) as Record<NotificationKind, z.ZodOptional<z.ZodBoolean>>
    )
    .refine((push) => Object.values(push).some((v) => v !== undefined)),
});

export const notificationsRouter = sessionRouter()
  /**
   * The live feed of the bell and team chat as SSE, one stream per tab for
   * both. A `notification` frame only says "something changed for you"; the
   * client refetches the list and count through the API, which applies the
   * access rules. A `chat` frame says what changed, by id (ChatEvent); a
   * `resync` frame that some of those were lost, and to read chat again. The
   * stream ends after ten minutes and the browser reconnects, which also
   * makes it refetch, so a tab that slept catches up the same way. The hub
   * holds one Valkey subscriber for all streams.
   */
  .get("/stream", async (c) => {
    const { user, session } = await requireSession();
    return eventStream(c, async (stream) => {
      let off = () => {};
      const channel = eventChannel(stream, {
        maxDurationMs: MAX_DURATION_MS,
        heartbeatMs: HEARTBEAT_MS,
        onClose: () => off(),
      });
      channel.write(": connected\n\n");
      off = notificationHub.subscribe(user.id, (event) => {
        // No direct conversation exists for an administrator acting as them:
        // even an empty frame would tell when there was a message.
        const isDirect =
          (event.type === "chat" && event.event.direct) ||
          (event.type === "notification" && event.direct);
        if (isDirect && session.impersonatedBy) return;
        channel.send(event.type, event.type === "chat" ? event.event : {});
        // What was lost may have been about the bell.
        if (event.type === "resync") channel.send("notification", {});
      });
      if (channel.closed) off();
      await channel.done;
    });
  })
  // With the newest rows of team chat (ChatNotice) among them, which the agents'
  // action leaves out. Their ids are marked read like the others.
  .get("/list-notifications", async (c) => c.json(await listNotifications()))
  .get("/get-unread-notification-count", async (c) =>
    c.json(await getUnreadNotificationCount())
  )
  .post(
    "/mark-notification-read",
    // `messageId`: the newest one the row of chat was shown with. A tab from
    // before this came does not send it.
    json(z.object({ id: uuidSchema, messageId: uuidSchema.optional() })),
    async (c) => {
      const { id, messageId } = c.req.valid("json");
      return c.json(await markNotificationRead(id, messageId));
    }
  )
  .post("/mark-all-notifications-read", async (c) =>
    c.json(await markAllNotificationsRead())
  )
  // The session user's push choice per kind (defaults filled in); the inbox
  // is always on, so there is nothing else to choose.
  .get("/preferences", async (c) => c.json(await getNotificationPreferences()))
  .put("/preferences", json(preferencesSchema), async (c) =>
    c.json(await setNotificationPreferences(c.req.valid("json").push))
  )
  // The instance's VAPID public key, which a browser subscribes with. Public
  // by nature; the private key never leaves the server.
  .get("/vapid-public-key", async (c) => {
    const { publicKey } = await getVapidKeys();
    return c.json({ publicKey });
  })
  // This browser's subscription, stored for the session user (upsert by
  // endpoint).
  .post("/subscriptions", json(subscriptionSchema), async (c) => {
    const { mode, ...subscription } = c.req.valid("json");
    return c.json(
      await saveDeviceSubscription(
        subscription,
        c.req.header("user-agent"),
        mode
      )
    );
  })
  // Forget one of the session user's own subscriptions.
  .delete(
    "/subscriptions",
    json(z.object({ endpoint: endpointSchema })),
    async (c) =>
      c.json(await removeDeviceSubscription(c.req.valid("json").endpoint))
  )
  // A fixed test message to one of the session user's own subscriptions.
  .post("/test", json(z.object({ endpoint: endpointSchema })), async (c) =>
    c.json(await sendTestPush(c.req.valid("json").endpoint))
  );
