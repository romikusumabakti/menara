import { and, eq, sql } from "drizzle-orm";
import { requireSession } from "@/lib/auth-session";
import { db } from "@/lib/db";
import { pushSubscriptions } from "@/lib/db/schema";
import {
  deletePushSubscription,
  recordPushFailure,
  recordPushSuccess,
} from "@/lib/notifications/push-store";
import {
  isAllowedPushEndpoint,
  PushEndpointInvalidError,
  sendWebPush,
} from "@/lib/push/send";
import { getVapidKeys } from "@/lib/push/vapid";
import { getLocale } from "@/server/context";
import { CodedHTTPException } from "@/server/errors";
import { getTranslatorFor } from "@/server/i18n";

// The browsers a user turned push on in (Account → Notifications → This
// device). Every statement here is scoped to the session user, except the
// subscribe upsert, which by design moves an endpoint to whoever subscribes
// it now: an endpoint is one browser profile, and the person signed in there
// is the one who should get its pushes.

/** What `PushSubscription.toJSON()` gives, validated by the route. */
export type DeviceSubscriptionInput = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

/** The page that "Send test notification" opens when clicked. */
const TEST_HREF = "/account?tab=notifications";
/** A test that cannot arrive within five minutes is no longer a test. */
const TEST_TTL_SECONDS = 300;
const USER_AGENT_MAX = 512;

function endpointInvalid(): never {
  throw new CodedHTTPException(
    400,
    "pushEndpointInvalid",
    "The subscription endpoint is not a known push service"
  );
}

/**
 * Stores this browser's subscription for the session user: an endpoint not
 * on a known push service is refused (400 pushEndpointInvalid) before it is
 * stored. Re-subscribing replaces the keys and forgets earlier failures.
 */
export async function saveDeviceSubscription(
  input: DeviceSubscriptionInput,
  userAgent: string | undefined
): Promise<{ success: true }> {
  if (!isAllowedPushEndpoint(input.endpoint)) endpointInvalid();
  const session = await requireSession();
  await db
    .insert(pushSubscriptions)
    .values({
      userId: session.user.id,
      endpoint: input.endpoint,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      userAgent: userAgent?.slice(0, USER_AGENT_MAX) || null,
    })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: {
        userId: sql`excluded.user_id`,
        p256dh: sql`excluded.p256dh`,
        auth: sql`excluded.auth`,
        userAgent: sql`excluded.user_agent`,
        failureCount: 0,
        lastFailureAt: null,
      },
    });
  return { success: true };
}

/**
 * Forgets one of the session user's subscriptions. Another user's endpoint
 * is left alone and answers like an unknown one.
 */
export async function removeDeviceSubscription(
  endpoint: string
): Promise<{ removed: boolean }> {
  const session = await requireSession();
  const removed = await db
    .delete(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.endpoint, endpoint),
        eq(pushSubscriptions.userId, session.user.id)
      )
    )
    .returning({ id: pushSubscriptions.id });
  return { removed: removed.length > 0 };
}

/**
 * "Send test notification": a fixed message in the page's language to one
 * of the session user's own subscriptions, with no inbox row (a device check,
 * not a notification). 404 pushSubscriptionNotFound when the endpoint is not
 * the caller's; 410 pushSubscriptionGone (and the row is deleted) when the
 * push service no longer knows it; 502 pushTestFailed `{ status }` for any
 * other refusal or no answer (status 0).
 */
export async function sendTestPush(
  endpoint: string
): Promise<{ success: true }> {
  const session = await requireSession();
  const [sub] = await db
    .select({
      id: pushSubscriptions.id,
      endpoint: pushSubscriptions.endpoint,
      p256dh: pushSubscriptions.p256dh,
      auth: pushSubscriptions.auth,
    })
    .from(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.endpoint, endpoint),
        eq(pushSubscriptions.userId, session.user.id)
      )
    )
    .limit(1);
  if (!sub) {
    throw new CodedHTTPException(
      404,
      "pushSubscriptionNotFound",
      "This browser has no push subscription on your account"
    );
  }

  const { t } = await getTranslatorFor(getLocale(), "notifications");
  const payload = JSON.stringify({
    title: t("test_title"),
    body: t("test_body"),
    href: TEST_HREF,
    tag: "menara-test",
  });

  let status: number;
  try {
    ({ status } = await sendWebPush(sub, payload, {
      vapid: await getVapidKeys(),
      ttl: TEST_TTL_SECONDS,
      urgency: "high",
    }));
  } catch (error) {
    if (error instanceof PushEndpointInvalidError) {
      await deletePushSubscription(sub.id);
      return gone();
    }
    // The endpoint embeds a per-device token: log the error's name only.
    console.error(
      "Test push failed:",
      error instanceof Error ? error.name : "unknown"
    );
    status = 0;
  }

  if (status >= 200 && status < 300) {
    await recordPushSuccess(sub.id);
    return { success: true };
  }
  if (status === 404 || status === 410) {
    await deletePushSubscription(sub.id);
    return gone();
  }
  await recordPushFailure(sub.id);
  throw new CodedHTTPException(
    502,
    "pushTestFailed",
    "The push service did not accept the test notification",
    { status }
  );
}

function gone(): never {
  throw new CodedHTTPException(
    410,
    "pushSubscriptionGone",
    "The push service no longer knows this browser's subscription"
  );
}
