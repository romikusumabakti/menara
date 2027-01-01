import { type Job, Worker } from "bullmq";
import { handleChatPush } from "@/lib/chat/push-job";
import { parseJobPayload } from "@/lib/jobs/payloads";
import { registerShutdown } from "@/lib/jobs/shutdown";
import {
  handleNotificationPush,
  handleSummaryPush,
} from "@/lib/notifications/push-job";
import { createRedisConnection, NOTIFICATIONS_QUEUE } from "@/lib/queue";

// The worker that delivers pushes, on its own queue so pushes and deploys
// never wait for each other. A push mostly waits on one HTTP round-trip to a
// push service, so ten run side by side.
const NOTIFICATIONS_CONCURRENCY = 10;

/**
 * Runs one job of the notifications queue. Throws only to have BullMQ retry
 * the subscriptions that got a 429, a 5xx or no answer; every other outcome
 * is recorded per subscription.
 */
export async function processNotificationJob(job: Job): Promise<unknown> {
  const name = job.name;
  switch (name) {
    case "notifications/push":
      return handleNotificationPush(parseJobPayload(name, job.data), job);
    case "notifications/push.summary":
      return handleSummaryPush(parseJobPayload(name, job.data), job);
    case "chat/push":
      return handleChatPush(parseJobPayload(name, job.data), job);
    default:
      throw new Error(
        `Job "${name}" does not belong on the notifications queue`
      );
  }
}

let notificationsWorker: Worker | undefined;

/**
 * Starts the push worker. Idempotent: a second call returns the existing
 * worker. No-op (null) without REDIS_URL, like the tasks worker.
 */
export function startNotificationWorker(): Worker | null {
  if (notificationsWorker) return notificationsWorker;
  if (!process.env.REDIS_URL) {
    console.warn("REDIS_URL not set — notification worker not started");
    return null;
  }
  const worker = new Worker(NOTIFICATIONS_QUEUE, processNotificationJob, {
    connection: createRedisConnection(),
    concurrency: NOTIFICATIONS_CONCURRENCY,
  });
  // A retried push throws on purpose; log the job, not its data (which holds
  // only ids).
  worker.on("failed", (job, err) => {
    console.error(`Notification job ${job?.name} (${job?.id}) failed:`, err);
  });
  registerShutdown(() => worker.close());
  notificationsWorker = worker;
  return worker;
}
