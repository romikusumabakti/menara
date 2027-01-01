import { randomUUID } from "node:crypto";
import { type ConnectionOptions, type JobsOptions, Queue } from "bullmq";
import IORedis from "ioredis";
import { migrateLegacyPayload } from "@/lib/jobs/legacy-payload";
import type { ServiceAction, ServiceRole } from "@/lib/services";
import { APP_TIMEZONE } from "@/lib/timezone";

// The BullMQ queue that carries every background operation but push
// delivery. Job type is discriminated by the job *name* (a key of JobMap);
// the worker switches on it.
export const TASKS_QUEUE = "menara-tasks";

// Push delivery runs on its own queue and worker (lib/notifications/worker),
// so a push never waits behind a deploy or a restore, and a push service
// outage (retries, slow answers) never takes the tasks worker's slots.
export const NOTIFICATIONS_QUEUE = "menara-notifications";
export const NOTIFICATION_JOB_NAMES = [
  "notifications/push",
  "notifications/push.summary",
  "chat/push",
] as const;
export type NotificationJobName = (typeof NOTIFICATION_JOB_NAMES)[number];

export function isNotificationJob(name: string): name is NotificationJobName {
  return (NOTIFICATION_JOB_NAMES as readonly string[]).includes(name);
}

// Job name → payload contract, shared by the enqueue side (server actions) and
// the worker. As with the old Inngest events, payloads carry only ids —
// credentials are re-loaded server-side in the worker so they never live in a
// Redis job record.
export type JobMap = {
  "db/backup.requested": {
    environmentId: string;
    compress?: boolean;
    database?: string;
    runId: string;
    // Free-text note stored with the backup row (at most 2000 characters).
    note?: string;
  };
  "db/restore.requested": {
    environmentId: string;
    filename: string;
    runId: string;
    restartBackend?: boolean;
    database?: string;
    // When set (and different from environmentId), the backup file is read from
    // this source environment's `dbBackupPath` instead of the target's. Only ever
    // an environment sharing the target's DB location (see dbLocationMatches), so
    // the target DB server reaches the source's backup dir without a file transfer.
    sourceEnvironmentId?: string;
    // Worker-only: the folder of a safety dump being restored by Undo, from
    // the previous-copy record (never from a client). Same server and
    // location as the target, so no transfer; the worker re-checks it
    // against the record.
    sourceFolder?: string;
    // The restore creates `database` (an agent's restore into a new
    // database, which needed no approval): the worker refuses with
    // restoreTargetExists when the database exists by the time it runs.
    expectAbsent?: boolean;
  };
  // Undo a swap restore (D ↔ D__previous, or D__previous → D when D is gone)
  // and delete a swap restore's previous copy (lib/jobs/previous-copy).
  "db/previous-copy.undo.requested": {
    environmentId: string;
    database: string;
    runId: string;
  };
  "db/previous-copy.delete.requested": {
    environmentId: string;
    database: string;
    runId: string;
  };
  "db/database.create.requested": {
    environmentId: string;
    database: string;
    runId: string;
  };
  "db/database.drop.requested": {
    environmentId: string;
    database: string;
    runId: string;
  };
  "db/database.rename.requested": {
    environmentId: string;
    from: string;
    to: string;
    runId: string;
  };
  "service/control.requested": {
    environmentId: string;
    role: ServiceRole;
    action: ServiceAction;
    runId: string;
  };
  "environment/mock-time.legacy": {
    environmentId: string;
    mockedAt: string;
    runId: string;
  };
  "environment/mock-time.reset-legacy": {
    environmentId: string;
    runId: string;
  };
  // --- Jira integration ---
  // Sweep one linked project. `full` ignores the stored cursor and re-reads the
  // whole remote project (the initial import, or a manual re-import).
  "jira/sync.project": {
    projectId: string;
    full?: boolean;
  };
  // A webhook told us one issue changed. Carries only ids — the handler
  // re-fetches from the API rather than trusting the delivered payload.
  "jira/issue.changed": {
    connectionId: string;
    jiraIssueId: string;
  };
  // Write a Menara edit back. Names WHICH fields changed, never their values,
  // so a delayed retry pushes current state instead of a stale one.
  "jira/push.issue": {
    issueId: string;
    fields: ("title" | "description" | "status" | "priority" | "assignee")[];
    // Who made the edit, so a push Jira refuses can be reported back to them.
    // Optional: jobs queued by an older build don't carry it.
    actorId?: string;
  };
  "jira/push.comment": {
    commentId: string;
  };
  // Import the changelog of every mirrored issue of a project into
  // issue_events (lib/jira/changelog-backfill.ts). Resumes from the cursor
  // stored on the link.
  "jira/changelog.backfill": {
    projectId: string;
  };
  // Copy the files of a project's mirrored issues that have no copy yet to
  // object storage (lib/jira/attachment-copy.ts).
  "jira/attachments.copy": {
    projectId: string;
  };
  // --- Menara deploy ---
  // Roll a deployment out. Carries only ids; the target, tag and SSH
  // credentials are re-read in the worker.
  "deploy/run.requested": {
    deploymentId: string;
    runId: string;
  };
  // Copy a release's artifact into Garage (lib/jobs/release). Carries only
  // ids; the release row says what to fetch.
  "release/prepare.requested": {
    releaseId: string;
    runId: string;
  };
  // Bring an environment up: deploy directories, shared database, first
  // deploys. Carries only ids; the steps live in provisioning_steps.
  "provision/run.requested": {
    environmentId: string;
    runId: string;
  };
  // Delete an environment: archive, bring down, remove (lib/jobs/teardown).
  // Carries only ids; the steps live in teardown_steps.
  "environment/teardown.requested": {
    environmentId: string;
    runId: string;
  };
  // Daily: delete the archives of deleted environments past their retention
  // (repeatable; see scheduleEnvironmentArchivePrune).
  "environment/archives.prune": Record<string, never>;
  // Release every expired deploy lock (repeatable; see scheduleDeployLockSweep).
  "deploy/lock-sweep": Record<string, never>;
  // Every 15 minutes: measure every server's disks (repeatable; see
  // scheduleDiskCheck).
  "disk.check": Record<string, never>;
  // Every 5 minutes: probe every environment's URL and services (repeatable;
  // see scheduleHealthCheck).
  "health.check": Record<string, never>;
  // Every minute: read every Proxmox connection's guests (repeatable; see
  // scheduleProxmoxSync).
  "proxmox.sync": Record<string, never>;
  // Hourly: delete assistant uploads no question carried within 24 h
  // (repeatable; see scheduleAssistantUploadPrune).
  "assistant/uploads.prune": Record<string, never>;
  // Delete comment files uploaded but never posted, after a day
  // (repeatable; see scheduleCommentDraftPrune).
  "issues/comment-drafts.prune": Record<string, never>;
  // Removes the chat files nobody can open any more, those never sent
  // included (repeatable; see scheduleChatFileSweep).
  "chat/files.sweep": Record<string, never>;
  // Every 5 min: fail comment pushes stuck pending with no live job
  // (repeatable; see scheduleCommentPushSweep).
  "issues/comment-push.sweep": Record<string, never>;
  // Hourly: delete temporary assistant chats idle for 24 h
  // (repeatable; see scheduleAssistantTemporaryPrune).
  "assistant/temporary.prune": Record<string, never>;
  // Every minute: mark agent approvals past their ten minutes expired
  // (repeatable; see scheduleApprovalExpiry).
  "approvals/expire": Record<string, never>;
  // --- Notifications ---
  // Push one inbox row to its recipient's browsers (lib/notifications/push-job).
  // The job id is the row id, so a row is pushed once. A retry carries the
  // subscriptions still to reach.
  "notifications/push": {
    notificationId: string;
    subscriptionIds?: string[];
  };
  // One push standing for several rows of one bulk issue action ("N issues
  // assigned to you"), sent instead of their own pushes
  // (lib/notifications#pushOncePerRecipient). A retry carries the
  // subscriptions still to reach.
  "notifications/push.summary": {
    userId: string;
    type: "issue_assigned" | "issue_status_changed";
    count: number;
    href: string;
    subscriptionIds?: string[];
  };
  // Push what a message of team chat left unread in a conversation or thread
  // (lib/chat/push-job), CHAT_PUSH_DELAY_MS after it was sent. Ids only: who
  // may still hear of it and what it says is decided when it runs. A retry
  // names the message that was pushed and carries the subscriptions still to
  // reach.
  "chat/push": {
    userId: string;
    conversationId: string;
    rootId: string | null;
    messageId: string;
    subscriptionIds?: string[];
  };
  // --- Instance self-backup ---
  // One backup of Menara itself (lib/instance-backup/archive). The
  // destination and retention are read from instance_settings in the worker.
  "instance/backup.run": { trigger: "schedule" | "manual" };
  // Hourly: check GitHub Releases and, with auto-update on, ask the host
  // updater for the available version inside the window
  // (server/services/instance-updates).
  "instance/update.check": Record<string, never>;
  // --- Instance SSH key ---
  // Move every password server to the instance key, or rotate the key, one
  // server at a time. Carries the ssh_key_jobs row id, which is also the
  // BullMQ job id; the requesting admin and the results live in that row.
  "server-key-move-all": { keyJobId: string };
  "server-key-rotate": { keyJobId: string };
};

export type JobName = keyof JobMap;

// BullMQ requires `maxRetriesPerRequest: null` on the ioredis connection it
// uses for blocking commands (BRPOPLPUSH etc.), otherwise it throws on the
// first reconnect. One connection is shared by the Queue (producer) here; the
// worker builds its own.
export function createRedisConnection(): IORedis {
  const url = process.env.REDIS_URL;
  if (!url) {
    throw new Error("REDIS_URL is not set");
  }
  return new IORedis(url, { maxRetriesPerRequest: null });
}

// One producer queue per queue name (sharing one connection) per process,
// created on first use.
let runsQueue: Queue | undefined;
let notificationsQueue: Queue | undefined;
let queueConnection: IORedis | undefined;

function getConnection(): ConnectionOptions {
  queueConnection ??= createRedisConnection();
  return queueConnection;
}

function getQueue(): Queue {
  runsQueue ??= new Queue(TASKS_QUEUE, { connection: getConnection() });
  return runsQueue;
}

function getNotificationsQueue(): Queue {
  notificationsQueue ??= new Queue(NOTIFICATIONS_QUEUE, {
    connection: getConnection(),
  });
  return notificationsQueue;
}

/** The producer queue's Valkey connection, for plain commands (locks). */
function getQueueConnection(): IORedis {
  getQueue();
  return queueConnection as IORedis;
}

// Per-job overrides on the defaults below. Kept to the few knobs that
// actually differ between job families rather than re-exporting BullMQ's whole
// options surface.
export type EnqueueOptions = {
  // Ops jobs stay at 1 (see below). Jira jobs are idempotent HTTP work and set
  // this higher so a 5xx or a network blip doesn't lose the update.
  attempts?: number;
  backoffMs?: number;
  // Collapses concurrent enqueues of the same logical work into one job (BullMQ
  // ignores an add whose id is already known). Used to keep two sweeps of one
  // project from racing each other.
  //
  // Note the retention interaction: BullMQ refuses a re-add while a job with
  // that id still EXISTS, including in the completed/failed retention lists. So
  // a job carrying an id is removed the moment it settles (see below) —
  // otherwise the second "Sync now" for a project would be silently dropped.
  jobId?: string;
  // Hold the job back this long before a worker may pick it up. A deploy that
  // finds its environment busy re-enqueues itself with a delay; it carries no
  // jobId, so the re-add is never deduplicated against the running job.
  delayMs?: number;
};

// Enqueue a background job. `attempts: 1` by default — no auto-retry, matching
// the old Inngest `retries: 0`: every ops handler is side-effecting and marks
// its run `failed` on error, so a blind retry would re-run partial work.
// Completed jobs are pruned aggressively (run state lives in the Postgres
// `runs` table, not the Redis job record); failed jobs are kept longer for
// debugging.
export async function enqueue<N extends JobName>(
  name: N,
  data: JobMap[N],
  options: EnqueueOptions = {}
): Promise<void> {
  await queueOf(name).add(name, data, jobOptions(options));
}

/** enqueue for several jobs of one kind, in one round trip. */
export async function enqueueAll<N extends JobName>(
  name: N,
  jobs: readonly { data: JobMap[N]; options?: EnqueueOptions }[]
): Promise<void> {
  await queueOf(name).addBulk(
    jobs.map(({ data, options }) => ({ name, data, opts: jobOptions(options) }))
  );
}

function queueOf(name: JobName): Queue {
  return isNotificationJob(name) ? getNotificationsQueue() : getQueue();
}

function jobOptions(options: EnqueueOptions = {}): JobsOptions {
  return {
    attempts: options.attempts ?? 1,
    ...(options.delayMs ? { delay: options.delayMs } : {}),
    ...(options.backoffMs
      ? { backoff: { type: "exponential", delay: options.backoffMs } }
      : {}),
    ...(options.jobId
      ? {
          jobId: options.jobId,
          // Retention would keep the id alive and block the next enqueue of the
          // same work; these jobs record their outcome in Postgres, not Redis.
          removeOnComplete: true,
          removeOnFail: true,
        }
      : {
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 500 },
        }),
  };
}

/**
 * The payloads of the jobs named `name` that have not finished yet (running,
 * waiting, delayed or prioritized), e.g. the restores a delete must not race.
 */
export async function pendingJobData<N extends JobName>(
  name: N
): Promise<JobMap[N][]> {
  const jobs = await getQueue().getJobs([
    "active",
    "waiting",
    "delayed",
    "prioritized",
    "waiting-children",
  ]);
  return (
    jobs
      .filter((job) => job?.name === name)
      // Read like the worker reads them: a job queued before the rename still
      // carries projectId/sourceProjectId.
      .map((job) => migrateLegacyPayload(name, job.data) as JobMap[N])
  );
}

const JIRA_WORK: ReadonlySet<string> = new Set<JobName>([
  "jira/sync.project",
  "jira/attachments.copy",
]);

/**
 * Whether a sync (scheduled, asked for, or full) or an attachment copy of this
 * project is waiting or running. By payload, not by job id: a scheduled sweep
 * has an id of its own. The scheduler's next sweep, always in the queue until
 * its time comes, does not count; a retry waiting for its backoff does.
 */
export async function jiraWorkPending(projectId: string): Promise<boolean> {
  const jobs = await getQueue().getJobs([
    "active",
    "waiting",
    "delayed",
    "prioritized",
  ]);
  const now = Date.now();
  return jobs.some(
    (job) =>
      job &&
      JIRA_WORK.has(job.name) &&
      job.data.projectId === projectId &&
      !(
        job.repeatJobKey &&
        job.attemptsMade === 0 &&
        job.timestamp + job.delay > now
      )
  );
}

/** Whether a job with this id is still queued, running or retained. */
export async function jobExists(jobId: string): Promise<boolean> {
  return (await getQueue().getJob(jobId)) != null;
}

// The `notifications/push` job: the first send plus retries for the
// subscriptions that got a 429, a 5xx or no answer, the first after 30 s and
// doubling (30 s … 4 min), well inside the message's 24 h TTL.
export const NOTIFICATION_PUSH_ATTEMPTS = 5;
export const NOTIFICATION_PUSH_BACKOFF_MS = 30_000;
/** So long a chat push waits for its message to be read or deleted. */
export const CHAT_PUSH_DELAY_MS = 10_000;

// How often the reconcile sweep runs per linked project. Frequent enough that a
// missed webhook is corrected within a coffee break, sparse enough that a dozen
// linked projects don't hammer the Jira rate limit.
export const JIRA_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

function jiraSchedulerId(projectId: string): string {
  return `jira-sweep-${projectId}`;
}

/**
 * Register the recurring Jira reconcile sweep for one linked project.
 *
 * The webhook is the fast path; this is the safety net that catches whatever it
 * dropped (delivery failure, app downtime, an edit made while the link was
 * disabled). `upsertJobScheduler` is keyed on the project, so re-registering
 * replaces the schedule instead of stacking a second one — which matters
 * because this is called on every link save AND on every worker boot.
 */
export async function scheduleJiraSweep(
  projectId: string,
  everyMs: number = JIRA_SWEEP_INTERVAL_MS
): Promise<void> {
  await getQueue().upsertJobScheduler(
    jiraSchedulerId(projectId),
    { every: everyMs },
    {
      name: "jira/sync.project",
      data: { projectId },
      opts: {
        attempts: 3,
        backoff: { type: "exponential", delay: 5_000 },
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}

/** Stop sweeping a project (link disabled or removed). */
export async function unscheduleJiraSweep(projectId: string): Promise<void> {
  await getQueue().removeJobScheduler(jiraSchedulerId(projectId));
}

// How often expired deploy locks are released. A lock past its expiry already
// stops blocking requests; the sweep is what deploys the builds it held.
export const DEPLOY_LOCK_SWEEP_INTERVAL_MS = 60_000;
const DEPLOY_LOCK_SWEEP_SCHEDULER_ID = "deploy-lock-sweep";

/**
 * Register the recurring deploy lock sweep. Keyed like the Jira sweep, so
 * calling it on every worker boot replaces the schedule instead of stacking a
 * second one.
 */
export async function scheduleDeployLockSweep(
  everyMs: number = DEPLOY_LOCK_SWEEP_INTERVAL_MS
): Promise<void> {
  await getQueue().upsertJobScheduler(
    DEPLOY_LOCK_SWEEP_SCHEDULER_ID,
    { every: everyMs },
    {
      name: "deploy/lock-sweep",
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}

// How often lapsed agent approvals are marked expired (lib/approvals/store).
// Every read expires them too; the job audits the ones nobody looks at.
export const APPROVAL_EXPIRY_INTERVAL_MS = 60_000;
const APPROVAL_EXPIRY_SCHEDULER_ID = "approvals-expire";

/**
 * Register the recurring approval expiry. Keyed like the deploy lock sweep,
 * so calling it on every worker boot replaces the schedule instead of
 * stacking a second one.
 */
export async function scheduleApprovalExpiry(
  everyMs: number = APPROVAL_EXPIRY_INTERVAL_MS
): Promise<void> {
  await getQueue().upsertJobScheduler(
    APPROVAL_EXPIRY_SCHEDULER_ID,
    { every: everyMs },
    {
      name: "approvals/expire",
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}

// How often every server's disks are measured (lib/disk/monitor).
export const DISK_CHECK_INTERVAL_MS = 15 * 60_000;
const DISK_CHECK_SCHEDULER_ID = "disk-check";
// Held while a sweep runs, so a sweep that outlasts the interval is never
// joined by the next one. The TTL only frees the lock of a worker that died
// mid-sweep; a sweep takes about a minute per four servers (connect, two
// commands, each bounded), so an hour covers well over 200 servers.
export const DISK_CHECK_LOCK_KEY = "menara:disk-check:lock";
export const DISK_CHECK_LOCK_TTL_MS = 60 * 60_000;

// Deletes the lock only while it still holds this holder's token: a lock that
// expired and was taken by another holder stays.
const RELEASE_LOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

/**
 * Runs `work` unless another holder has `key` (SET NX PX on the queue's
 * Valkey connection, expiring after `ttlMs`). True when it ran, false when
 * skipped. The lock is released when the work settles, also when it throws.
 */
export async function runExclusive(
  key: string,
  ttlMs: number,
  work: () => Promise<void>
): Promise<boolean> {
  const client = getQueueConnection();
  const token = randomUUID();
  if ((await client.set(key, token, "PX", ttlMs, "NX")) !== "OK") return false;
  try {
    await work();
    return true;
  } finally {
    await client.eval(RELEASE_LOCK, 1, key, token).catch((error: unknown) => {
      console.error(`Releasing lock ${key} failed:`, error);
    });
  }
}

/**
 * Register the recurring disk check. Keyed like the deploy lock sweep, so
 * calling it on every worker boot replaces the schedule instead of stacking a
 * second one.
 */
export async function scheduleDiskCheck(
  everyMs: number = DISK_CHECK_INTERVAL_MS
): Promise<void> {
  await getQueue().upsertJobScheduler(
    DISK_CHECK_SCHEDULER_ID,
    { every: everyMs },
    {
      name: "disk.check",
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}

// How often every environment's URL and services are probed (lib/health/monitor).
export const HEALTH_CHECK_INTERVAL_MS = 5 * 60_000;
const HEALTH_CHECK_SCHEDULER_ID = "health-check";
// Held while a sweep runs, so a sweep that outlasts the interval is never
// joined by the next one. The TTL only frees the lock of a worker that died
// mid-sweep; a sweep is bounded by its probes (10 s URL, 5 s connect, 15 s per
// service command, a wedged session abandoned after its first timeout: about
// 20-50 s per environment at worst), so half an hour at 8 at once covers
// several hundred environments even with every host unresponsive.
export const HEALTH_CHECK_LOCK_KEY = "menara:health-check:lock";
export const HEALTH_CHECK_LOCK_TTL_MS = 30 * 60_000;

/**
 * Register the recurring health check. Keyed like the disk check, so calling
 * it on every worker boot replaces the schedule instead of stacking a second
 * one.
 */
export async function scheduleHealthCheck(
  everyMs: number = HEALTH_CHECK_INTERVAL_MS
): Promise<void> {
  await getQueue().upsertJobScheduler(
    HEALTH_CHECK_SCHEDULER_ID,
    { every: everyMs },
    {
      name: "health.check",
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}

// How often every Proxmox connection's guests are read (lib/proxmox/sync).
export const PROXMOX_SYNC_INTERVAL_MS = 60_000;
const PROXMOX_SYNC_SCHEDULER_ID = "proxmox-sync";
// Held while a sync runs (the job and "Sync now"), so two never overlap. The
// TTL only frees the lock of a process that died mid-sync: a sync is one list
// call per connection plus at most a few dozen config reads, each bounded by
// the client's 15 s timeout.
export const PROXMOX_SYNC_LOCK_KEY = "menara:proxmox-sync:lock";
export const PROXMOX_SYNC_LOCK_TTL_MS = 10 * 60_000;

/**
 * Register the recurring Proxmox sync. Keyed like the disk check, so calling
 * it on every worker boot replaces the schedule instead of stacking a second
 * one.
 */
export async function scheduleProxmoxSync(
  everyMs: number = PROXMOX_SYNC_INTERVAL_MS
): Promise<void> {
  await getQueue().upsertJobScheduler(
    PROXMOX_SYNC_SCHEDULER_ID,
    { every: everyMs },
    {
      name: "proxmox.sync",
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}

const INSTANCE_BACKUP_SCHEDULER_ID = "instance-backup";
/** The job id of a manual run: a second click while one waits is dropped. */
export const INSTANCE_BACKUP_MANUAL_JOB_ID = "instance-backup-manual";

/** The daily cron pattern for a backup time `HH:MM`. */
export function instanceBackupCron(time: string): string {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) throw new Error(`Invalid backup time: ${time}`);
  return `${Number(match[2])} ${Number(match[1])} * * *`;
}

/**
 * Register the daily instance backup at `time` (HH:MM) in the instance time
 * zone. Keyed like the other schedulers, so a settings change or a worker
 * boot replaces the schedule instead of stacking a second one.
 */
export async function scheduleInstanceBackup(
  time: string,
  tz: string = APP_TIMEZONE
): Promise<void> {
  await getQueue().upsertJobScheduler(
    INSTANCE_BACKUP_SCHEDULER_ID,
    { pattern: instanceBackupCron(time), tz },
    {
      name: "instance/backup.run",
      data: { trigger: "schedule" },
      opts: {
        attempts: 1,
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}

const INSTANCE_UPDATE_CHECK_SCHEDULER_ID = "instance-update-check";

/** Hourly, on the hour in the instance time zone. */
export const INSTANCE_UPDATE_CHECK_CRON = "0 * * * *";

/**
 * Register the hourly update check. Keyed like the other schedulers, so
 * every worker boot replaces it instead of stacking a second one.
 */
export async function scheduleInstanceUpdateCheck(
  tz: string = APP_TIMEZONE
): Promise<void> {
  await getQueue().upsertJobScheduler(
    INSTANCE_UPDATE_CHECK_SCHEDULER_ID,
    { pattern: INSTANCE_UPDATE_CHECK_CRON, tz },
    {
      name: "instance/update.check",
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}

const ENVIRONMENT_ARCHIVE_PRUNE_SCHEDULER_ID = "environment-archives-prune";

/** Daily at 03:40 in the instance time zone, off the hour of other jobs. */
export const ENVIRONMENT_ARCHIVE_PRUNE_CRON = "40 3 * * *";

/**
 * Register the daily prune of deleted environments' archives
 * (server/services/environment-archives). Keyed like the other schedulers,
 * so every worker boot replaces it instead of stacking a second one.
 */
export async function scheduleEnvironmentArchivePrune(
  tz: string = APP_TIMEZONE
): Promise<void> {
  await getQueue().upsertJobScheduler(
    ENVIRONMENT_ARCHIVE_PRUNE_SCHEDULER_ID,
    { pattern: ENVIRONMENT_ARCHIVE_PRUNE_CRON, tz },
    {
      name: "environment/archives.prune",
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}

const ASSISTANT_TEMPORARY_PRUNE_SCHEDULER_ID = "assistant-temporary-prune";
export const ASSISTANT_TEMPORARY_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Register the hourly prune of temporary assistant chats
 * (lib/assistant/upload-prune). Keyed like the other schedulers, so every
 * worker boot replaces it instead of stacking a second one.
 */
export async function scheduleAssistantTemporaryPrune(
  everyMs: number = ASSISTANT_TEMPORARY_PRUNE_INTERVAL_MS
): Promise<void> {
  await getQueue().upsertJobScheduler(
    ASSISTANT_TEMPORARY_PRUNE_SCHEDULER_ID,
    { every: everyMs },
    {
      name: "assistant/temporary.prune",
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}

const ASSISTANT_UPLOAD_PRUNE_SCHEDULER_ID = "assistant-uploads-prune";
export const ASSISTANT_UPLOAD_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Register the hourly prune of unsent assistant uploads
 * (lib/assistant/upload-prune). Keyed like the other schedulers, so
 * every worker boot replaces it instead of stacking a second one.
 */
export async function scheduleAssistantUploadPrune(
  everyMs: number = ASSISTANT_UPLOAD_PRUNE_INTERVAL_MS
): Promise<void> {
  await getQueue().upsertJobScheduler(
    ASSISTANT_UPLOAD_PRUNE_SCHEDULER_ID,
    { every: everyMs },
    {
      name: "assistant/uploads.prune",
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}

const COMMENT_PUSH_SWEEP_SCHEDULER_ID = "issues-comment-push-sweep";
export const COMMENT_PUSH_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Register the sweep that fails comment pushes stuck `pending`
 * (lib/jira/push#failStuckCommentPushes). Keyed like the other schedulers,
 * so every worker boot replaces it instead of stacking a second one.
 */
export async function scheduleCommentPushSweep(
  everyMs: number = COMMENT_PUSH_SWEEP_INTERVAL_MS
): Promise<void> {
  await getQueue().upsertJobScheduler(
    COMMENT_PUSH_SWEEP_SCHEDULER_ID,
    { every: everyMs },
    {
      name: "issues/comment-push.sweep",
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}

const COMMENT_DRAFT_PRUNE_SCHEDULER_ID = "issues-comment-drafts-prune";

/** Daily at 03:50 in the instance time zone, off the hour of other jobs. */
export const COMMENT_DRAFT_PRUNE_CRON = "50 3 * * *";

/**
 * Register the daily prune of comment files never posted
 * (server/services/comment-attachments#deleteStaleDrafts). Keyed like the
 * other schedulers, so every worker boot replaces it instead of stacking a
 * second one.
 */
export async function scheduleCommentDraftPrune(
  tz: string = APP_TIMEZONE
): Promise<void> {
  await getQueue().upsertJobScheduler(
    COMMENT_DRAFT_PRUNE_SCHEDULER_ID,
    { pattern: COMMENT_DRAFT_PRUNE_CRON, tz },
    {
      name: "issues/comment-drafts.prune",
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}

const CHAT_FILE_SWEEP_SCHEDULER_ID = "chat-files-sweep";

/** Daily at 04:00 in the instance time zone, off the hour of other jobs. */
export const CHAT_FILE_SWEEP_CRON = "0 4 * * *";

/**
 * Register the daily sweep of chat files (lib/chat/files#sweepChatFiles).
 * Keyed like the other schedulers, so every worker boot replaces it instead of
 * stacking a second one.
 */
export async function scheduleChatFileSweep(
  tz: string = APP_TIMEZONE
): Promise<void> {
  await getQueue().upsertJobScheduler(
    CHAT_FILE_SWEEP_SCHEDULER_ID,
    { pattern: CHAT_FILE_SWEEP_CRON, tz },
    {
      name: "chat/files.sweep",
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: { count: 20 },
        removeOnFail: { count: 50 },
      },
    }
  );
}
