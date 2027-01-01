import { Worker } from "bullmq";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { jiraProjectLinks } from "@/lib/db/schema";
import { failInterruptedDatabaseRuns } from "@/lib/db-restore/runs";
import { sweepExpiredLocks } from "@/lib/deploy/lock-release";
import { failStaleDeployments } from "@/lib/jobs/deploy";
import { processJob } from "@/lib/jobs/processor";
import { registerShutdown } from "@/lib/jobs/shutdown";
import { failStaleProvisionRuns } from "@/lib/provisioning/repository";
import {
  createRedisConnection,
  scheduleApprovalExpiry,
  scheduleAssistantTemporaryPrune,
  scheduleAssistantUploadPrune,
  scheduleChatFileSweep,
  scheduleCommentDraftPrune,
  scheduleCommentPushSweep,
  scheduleDeployLockSweep,
  scheduleDiskCheck,
  scheduleEnvironmentArchivePrune,
  scheduleHealthCheck,
  scheduleInstanceUpdateCheck,
  scheduleJiraSweep,
  scheduleProxmoxSync,
  TASKS_QUEUE,
} from "@/lib/queue";
import { failStaleTeardownRuns } from "@/lib/teardown/repository";

// Concurrency cap. Handlers mostly wait on remote SSH/SQL round-trips, so a
// handful can run in parallel without straining the app container. The old
// Inngest setup ran functions concurrently across events; this preserves that
// without letting an unbounded burst of jobs open unbounded SSH sessions.
const WORKER_CONCURRENCY = 5;

// One worker per process: a second caller gets the existing one instead of a
// second Worker consuming the same queue.
let tasksWorker: Worker | undefined;

// Starts the BullMQ worker that drains the runs queue. Idempotent: a second
// call returns the existing worker. No-op (returns null) when REDIS_URL is
// unset so the app still boots for local development without Redis — only the
// background operations are unavailable.
export function startWorker(): Worker | null {
  if (tasksWorker) return tasksWorker;
  if (!process.env.REDIS_URL) {
    console.warn("REDIS_URL not set — background job worker not started");
    return null;
  }

  // Started below, once the database runs a stopped worker left running are
  // failed: a job of this process must never be taken for one of those.
  const worker = new Worker(TASKS_QUEUE, processJob, {
    connection: createRedisConnection(),
    concurrency: WORKER_CONCURRENCY,
    autorun: false,
  });

  // A job's own handler records run success/failure in Postgres; this is a
  // last-resort log for infrastructure-level failures (Redis hiccup, handler
  // throwing before it could write the run row).
  worker.on("failed", (job, err) => {
    console.error(`Job ${job?.name} (${job?.id}) failed:`, err);
  });

  // Drain in-flight jobs on shutdown instead of leaving them stalled for the
  // stalled-job reaper. Registered once, alongside the single worker instance;
  // the shared handler also drains the assistant worker before exiting.
  registerShutdown(() => worker.close());

  // Job schedulers live in Redis, so they normally survive a restart — but a
  // flushed Redis, a fresh deploy, or a link created while the worker was down
  // would leave a project unswept. Re-upserting every enabled link on boot is
  // idempotent (same scheduler key) and makes the DB the source of truth.
  restoreJiraSweeps().catch((error) => {
    console.error("Failed to restore Jira sweep schedules:", error);
  });

  // A deploy whose worker died mid-run stays `running` and blocks its
  // environment; fail the ones older than any live deploy can be.
  failStaleDeployments().catch((error) => {
    console.error("Failed to sweep stale deployments:", error);
  });

  // A provision run still `started` at boot lost its job with the old worker
  // (single worker); fail it so the environment can be provisioned again.
  failStaleProvisionRuns().catch((error) => {
    console.error("Failed to sweep stale provision runs:", error);
  });

  // Likewise a teardown run: fail it and its running steps (stepFailed), so
  // the teardown can be retried from the step it stopped at.
  failStaleTeardownRuns().catch((error) => {
    console.error("Failed to sweep stale teardown runs:", error);
  });

  // A restore, undo, delete, drop or rename still `started` at boot lost its
  // worker part way; it is failed for someone to check and never re-run
  // (lib/db-restore/runs). Only then does the worker take jobs, so the sweep
  // cannot catch a run this process has just started.
  failInterruptedDatabaseRuns()
    .catch((error) => {
      console.error("Failed to sweep interrupted database runs:", error);
    })
    .finally(() => {
      worker.run().catch((error) => {
        console.error("The job worker stopped:", error);
      });
    });

  // Expired deploy locks are released every 60 s by a repeatable job. Its
  // scheduler lives in Redis like the Jira ones, so re-register it on boot,
  // and release right away what expired while the worker was down.
  scheduleDeployLockSweep().catch((error) => {
    console.error("Failed to schedule the deploy lock sweep:", error);
  });
  sweepExpiredLocks().catch((error) => {
    console.error("Failed to sweep expired deploy locks:", error);
  });

  // Every server's disks are measured every 15 minutes; its scheduler lives
  // in Redis.
  scheduleDiskCheck().catch((error) => {
    console.error("Failed to schedule the disk check:", error);
  });

  // Every environment's URL and services are probed every 5 minutes; its
  // scheduler lives in Redis.
  scheduleHealthCheck().catch((error) => {
    console.error("Failed to schedule the health check:", error);
  });

  // Every Proxmox connection's guests are read every minute; its scheduler
  // lives in Redis.
  scheduleProxmoxSync().catch((error) => {
    console.error("Failed to schedule the Proxmox sync:", error);
  });

  // The hourly release check (and auto-update); its scheduler lives in Redis.
  scheduleInstanceUpdateCheck().catch((error) => {
    console.error("Failed to schedule the instance update check:", error);
  });

  // The daily prune of deleted environments' archives; its scheduler lives
  // in Redis.
  scheduleEnvironmentArchivePrune().catch((error) => {
    console.error("Failed to schedule the environment archive prune:", error);
  });

  // The hourly prune of assistant uploads no question carried; its
  // scheduler lives in Redis.
  scheduleAssistantUploadPrune().catch((error) => {
    console.error("Failed to schedule the assistant upload prune:", error);
  });

  // The daily prune of comment files never posted; its scheduler lives in
  // Redis.
  scheduleCommentDraftPrune().catch((error) => {
    console.error("Failed to schedule the comment file prune:", error);
  });

  // The daily sweep of chat files nobody can open any more; its scheduler
  // lives in Redis.
  scheduleChatFileSweep().catch((error) => {
    console.error("Failed to schedule the chat file sweep:", error);
  });

  // Every 5 min: comment pushes stuck pending with no job become failed, so
  // Retry is offered; its scheduler lives in Redis.
  scheduleCommentPushSweep().catch((error) => {
    console.error("Failed to schedule the comment push sweep:", error);
  });

  // The hourly prune of temporary assistant chats idle for 24 h; its
  // scheduler lives in Redis.
  scheduleAssistantTemporaryPrune().catch((error) => {
    console.error(
      "Failed to schedule the assistant temporary chat prune:",
      error
    );
  });

  // Agent approvals past their ten minutes are marked expired every minute
  // (reads expire them too); its scheduler lives in Redis.
  scheduleApprovalExpiry().catch((error) => {
    console.error("Failed to schedule the approval expiry:", error);
  });

  tasksWorker = worker;
  return worker;
}

async function restoreJiraSweeps(): Promise<void> {
  const links = await db
    .select({ projectId: jiraProjectLinks.projectId })
    .from(jiraProjectLinks)
    .where(eq(jiraProjectLinks.enabled, true));
  for (const link of links) await scheduleJiraSweep(link.projectId);
}
