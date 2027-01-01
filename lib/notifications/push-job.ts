import { createHash } from "node:crypto";
import type { NotificationType } from "@/lib/db/schema";
import { PUSH_RETRY_SUBSCRIPTIONS_MAX } from "@/lib/jobs/payloads";
import { pushEnabled } from "@/lib/notifications/prefs";
import {
  deletePushSubscription,
  loadPushTarget,
  loadUserPushTarget,
  type PushTarget,
  recordPushFailure,
  recordPushSuccess,
} from "@/lib/notifications/push-store";
import { renderPush, renderSummaryPush } from "@/lib/notifications/render";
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
  "environment_down",
]);
/** Title and body length once a message proved too large to send. */
const SHORT_TEXT = 120;

/** What the handlers need of a BullMQ job. */
export type PushJob<D = JobMap["notifications/push"]> = {
  attemptsMade: number;
  opts: { attempts?: number };
  updateData(data: D): Promise<void>;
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
  const href = notification.href ?? "/";
  return sendToSubscriptions({
    subscriptions: target.subscriptions,
    vapid: await getVapidKeys(),
    urgency: HIGH_URGENCY.has(notification.type) ? "high" : "normal",
    text: await renderPush(notification, target.locale),
    href,
    tag: `${notification.type}:${href}`,
    job,
    label: `notification ${data.notificationId}`,
    retryWith: (subscriptionIds) => ({
      notificationId: data.notificationId,
      subscriptionIds,
    }),
  });
}

/**
 * The `notifications/push.summary` job: one push standing for the several
 * rows a bulk issue action wrote for this user ("N issues assigned to you").
 * Same delivery, retry and preference rules as a row's push.
 */
export async function handleSummaryPush(
  data: JobMap["notifications/push.summary"],
  job: PushJob<JobMap["notifications/push.summary"]>
): Promise<{ sent: number; skipped?: "missing" | "disabled" }> {
  const { subscriptionIds, ...summary } = data;
  const target = await loadUserPushTarget(summary.userId, subscriptionIds);
  if (!target) return { sent: 0, skipped: "missing" };
  if (!pushEnabled(target.prefs, summary.type)) {
    return { sent: 0, skipped: "disabled" };
  }
  if (target.subscriptions.length === 0) return { sent: 0 };
  return sendToSubscriptions({
    subscriptions: target.subscriptions,
    vapid: await getVapidKeys(),
    urgency: "normal",
    text: await renderSummaryPush(summary.type, summary.count, target.locale),
    href: summary.href,
    tag: `${summary.type}:${summary.href}`,
    job,
    label: `summary for user ${summary.userId}`,
    retryWith: (ids) => ({ ...summary, subscriptionIds: ids }),
  });
}

/** Sends one push to these browsers; what it does on a failure is above. */
export async function sendToSubscriptions<D>(input: {
  subscriptions: PushTarget["subscriptions"];
  vapid: SendWebPushOptions["vapid"];
  urgency: SendWebPushOptions["urgency"];
  text: { title: string; body: string };
  href: string;
  /** A push with the same tag replaces this one, on the device too. */
  tag: string;
  job: PushJob<D>;
  /** Names the push in the retry error. */
  label: string;
  /** The job data a retry carries: the subscriptions still to reach. */
  retryWith: (subscriptionIds: string[]) => D;
}): Promise<{ sent: number }> {
  const { text, href, tag, job } = input;
  const opts: SendWebPushOptions = {
    vapid: input.vapid,
    ttl: PUSH_TTL_SECONDS,
    urgency: input.urgency,
    topic: topicFor(tag),
  };
  const payload = (title: string, body: string) =>
    JSON.stringify({ title, body, href, tag });

  // One device at a time: a user has a handful, and each send is bounded.
  const outcomes: { id: string; outcome: Outcome }[] = [];
  for (const sub of input.subscriptions) {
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

  // Bounded like the payload schema, so the retry's own data is never
  // refused: devices past the bound get this one attempt only.
  const retry = outcomes
    .filter((o) => o.outcome === "retry")
    .map((o) => o.id)
    .slice(0, PUSH_RETRY_SUBSCRIPTIONS_MAX);
  const lastAttempt =
    job.attemptsMade + 1 >= (job.opts.attempts ?? NOTIFICATION_PUSH_ATTEMPTS);
  if (retry.length > 0 && !lastAttempt) {
    await job.updateData(input.retryWith(retry));
    throw new Error(
      `Push ${input.label} will be retried for ${retry.length} subscription(s)`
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
