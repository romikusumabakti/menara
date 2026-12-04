import { createHash } from "node:crypto";
import type { NotificationType } from "@/lib/db/schema";
import { pushEnabled } from "@/lib/notifications/prefs";
import {
  deletePushSubscription,
  loadPushTarget,
  type PushTarget,
  recordPushFailure,
  recordPushSuccess,
} from "@/lib/notifications/push-store";
import { renderPush } from "@/lib/notifications/render";
import {
  PushEndpointInvalidError,
  PushPayloadTooLargeError,
  type SendWebPushOptions,
  sendWebPush,
} from "@/lib/push/send";
import { getVapidKeys } from "@/lib/push/vapid";
import { type JobMap, NOTIFICATION_PUSH_ATTEMPTS } from "@/lib/queue";

// The `notifications/push` job: delivers one inbox row to every browser its
// recipient enabled push on. The row is the notification; a push that never
// arrives costs only the alert, the bell still shows it.

export { NOTIFICATION_PUSH_ATTEMPTS } from "@/lib/queue";

/** A push service keeps an undelivered message this long (24 h). */
const PUSH_TTL_SECONDS = 86_400;
const HIGH_URGENCY: ReadonlySet<NotificationType> = new Set([
  "run_failed",
  "jira_push_failed",
  "server_disk_low",
]);
/** Title and body length once a message proved too large to send. */
const SHORT_TEXT = 120;

/** What the handler needs of a BullMQ job. */
export type PushJob = {
  attemptsMade: number;
  opts: { attempts?: number };
  updateData(data: JobMap["notifications/push"]): Promise<void>;
};

type Outcome = "sent" | "gone" | "failed" | "retry";

/**
 * Sends the row's push to each subscription. 404/410 and an endpoint outside
 * the push services delete the subscription; 429, 5xx and no answer are
 * retried by the job for those subscriptions only (the job throws after
 * saving their ids); any other status is a recorded failure. One
 * subscription never stops the others.
 */
export async function handleNotificationPush(
  data: JobMap["notifications/push"],
  job: PushJob
): Promise<{ sent: number; skipped?: "missing" | "disabled" }> {
  const target = await loadPushTarget(
    data.notificationId,
    data.subscriptionIds
  );
  if (!target) return { sent: 0, skipped: "missing" };
  const { notification } = target;
  if (!pushEnabled(target.prefs, notification.type)) {
    return { sent: 0, skipped: "disabled" };
  }
  if (target.subscriptions.length === 0) return { sent: 0 };

  const text = await renderPush(notification, target.locale);
  const href = notification.href ?? "/";
  const tag = `${notification.type}:${href}`;
  const opts: SendWebPushOptions = {
    vapid: await getVapidKeys(),
    ttl: PUSH_TTL_SECONDS,
    urgency: HIGH_URGENCY.has(notification.type) ? "high" : "normal",
    topic: topicFor(tag),
  };
  const payload = (title: string, body: string) =>
    JSON.stringify({ title, body, href, tag });

  // One device at a time: a user has a handful, and each send is bounded.
  const outcomes: { id: string; outcome: Outcome }[] = [];
  for (const sub of target.subscriptions) {
    const outcome = await deliver(
      sub,
      opts,
      payload(text.title, text.body),
      () => payload(shorten(text.title), shorten(text.body))
    );
    await record(sub.id, outcome).catch((error: unknown) => {
      console.error("Recording a push outcome failed:", error);
    });
    outcomes.push({ id: sub.id, outcome });
  }

  const retry = outcomes.filter((o) => o.outcome === "retry").map((o) => o.id);
  const lastAttempt =
    job.attemptsMade + 1 >= (job.opts.attempts ?? NOTIFICATION_PUSH_ATTEMPTS);
  if (retry.length > 0 && !lastAttempt) {
    await job.updateData({
      notificationId: data.notificationId,
      subscriptionIds: retry,
    });
    throw new Error(
      `Push for notification ${data.notificationId} will be retried for ${retry.length} subscription(s)`
    );
  }
  return { sent: outcomes.filter((o) => o.outcome === "sent").length };
}

async function deliver(
  sub: PushTarget["subscriptions"][number],
  opts: SendWebPushOptions,
  message: string,
  shorter: () => string
): Promise<Outcome> {
  try {
    let result: { status: number };
    try {
      result = await sendWebPush(sub, message, opts);
    } catch (error) {
      if (!(error instanceof PushPayloadTooLargeError)) throw error;
      // Once, shorter; a second refusal is a recorded failure below.
      result = await sendWebPush(sub, shorter(), opts);
    }
    return outcomeOf(result.status);
  } catch (error) {
    if (error instanceof PushEndpointInvalidError) return "gone";
    if (error instanceof PushPayloadTooLargeError) return "failed";
    // No answer (network, timeout): worth another try.
    console.error("Push delivery failed:", errorName(error));
    return "retry";
  }
}

function outcomeOf(status: number): Outcome {
  if (status >= 200 && status < 300) return "sent";
  if (status === 404 || status === 410) return "gone";
  if (status === 429 || status >= 500) return "retry";
  return "failed";
}

async function record(id: string, outcome: Outcome): Promise<void> {
  if (outcome === "sent") return recordPushSuccess(id);
  if (outcome === "gone") return deletePushSubscription(id);
  return recordPushFailure(id);
}

function shorten(text: string): string {
  return text.length > SHORT_TEXT ? `${text.slice(0, SHORT_TEXT - 1)}…` : text;
}

/**
 * The RFC 8030 Topic for a tag: an undelivered push of the same kind and
 * target is replaced instead of piling up. ≤ 32 base64url characters.
 */
function topicFor(tag: string): string {
  return createHash("sha256").update(tag).digest("base64url").slice(0, 32);
}

// The endpoint embeds a per-device token: log the error's name, not its text.
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}
