import { and, eq, or, sql } from "drizzle-orm";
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
import { consumeMinuteQuota } from "@/lib/rate-limit";
import { getLocale } from "@/server/context";
import { CodedHTTPException } from "@/server/errors";
import { getTranslatorFor } from "@/server/i18n";

// The browsers a user turned push on in (Account → Notifications → This
// device). Every statement here is scoped to the session user. A row also
// belongs to the sign-in session that registered it (deleted with it). The
// explicit Enable moves an endpoint to another account only when that
// account presents the subscription's own auth secret, i.e. it is signed in
// on the same browser profile; the re-send on app load never moves one.

/** What `PushSubscription.toJSON()` gives, validated by the route. */
export type DeviceSubscriptionInput = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

/**
 * `enable`: the user clicked Enable on this device, which may take the
 * endpoint over from another account (same auth secret). `refresh`: the
 * re-send on app load, which only updates a row the caller already owns.
 */
export type DeviceSubscriptionMode = "enable" | "refresh";

/** The page that "Send test notification" opens when clicked. */
const TEST_HREF = "/account?tab=notifications";
/** A test that cannot arrive within five minutes is no longer a test. */
const TEST_TTL_SECONDS = 300;
const USER_AGENT_MAX = 512;
/** Test pushes a user may send per minute. */
const TEST_PER_MINUTE = 5;

function refuseImpersonation(): never {
  throw new CodedHTTPException(
    403,
    "pushImpersonation",
    "Push cannot be managed while impersonating a user"
  );
}

function endpointInvalid(): never {
  throw new CodedHTTPException(
    400,
    "pushEndpointInvalid",
    "The subscription endpoint is not a known push service"
  );
}

/**
 * Stores this browser's subscription for the session user and session. An
 * endpoint not on a known push service is refused (400 pushEndpointInvalid)
 * before it is stored; an impersonation session may not subscribe (403
 * pushImpersonation): the admin's browser would get the user's pushes.
 * Re-subscribing replaces the keys and forgets earlier failures. Another
 * user's endpoint moves to the caller only on `enable` with the same auth
 * secret; otherwise (always on `refresh`) 409 pushEndpointTaken and the row
 * is left as it was.
 */
export async function saveDeviceSubscription(
  input: DeviceSubscriptionInput,
  userAgent: string | undefined,
  mode: DeviceSubscriptionMode = "enable"
): Promise<{ success: true }> {
  if (!isAllowedPushEndpoint(input.endpoint)) endpointInvalid();
  const session = await requireSession();
  if (session.session.impersonatedBy) refuseImpersonation();
  const ownRow = eq(pushSubscriptions.userId, sql`excluded.user_id`);
  const saved = await db
    .insert(pushSubscriptions)
    .values({
      userId: session.user.id,
      sessionId: session.session.id,
      endpoint: input.endpoint,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      userAgent: userAgent?.slice(0, USER_AGENT_MAX) || null,
    })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: {
        userId: sql`excluded.user_id`,
        sessionId: sql`excluded.session_id`,
        p256dh: sql`excluded.p256dh`,
        auth: sql`excluded.auth`,
        userAgent: sql`excluded.user_agent`,
        failureCount: 0,
        lastFailureAt: null,
      },
      setWhere:
        mode === "refresh"
          ? ownRow
          : or(ownRow, eq(pushSubscriptions.auth, sql`excluded.auth`)),
    })
    .returning({ id: pushSubscriptions.id });
  if (saved.length === 0) {
    throw new CodedHTTPException(
      409,
      "pushEndpointTaken",
      "This push endpoint belongs to another account"
    );
  }
  return { success: true };
}

/**
 * Forgets one of the session user's subscriptions. Another user's endpoint
 * is left alone and answers like an unknown one. Refused in an impersonation
 * session (403 pushImpersonation): the admin may not drop the user's devices.
 */
export async function removeDeviceSubscription(
  endpoint: string
): Promise<{ removed: boolean }> {
  const session = await requireSession();
  if (session.session.impersonatedBy) refuseImpersonation();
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
 * not a notification), at most 5 a minute per user (429
 * pushTestRateLimited `{ retryAfterSeconds }`). 404 pushSubscriptionNotFound when the endpoint is not
 * the caller's; 410 pushSubscriptionGone (and the row is deleted) when the
 * push service no longer knows it; 502 pushTestFailed `{ status }` for any
 * other refusal or no answer (status 0). Refused in an impersonation session
 * (403 pushImpersonation).
 */
export async function sendTestPush(
  endpoint: string
): Promise<{ success: true }> {
  const session = await requireSession();
  if (session.session.impersonatedBy) refuseImpersonation();
  // Counted before the lookup, so probing endpoints is limited too.
  const quota = await consumeMinuteQuota(
    `push:test:${session.user.id}`,
    TEST_PER_MINUTE
  );
  if (!quota.ok) {
    throw new CodedHTTPException(
      429,
      "pushTestRateLimited",
      "Too many test notifications; try again in a minute",
      { retryAfterSeconds: quota.retryAfterSeconds }
    );
  }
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
