import { and, asc, eq, gt, inArray, isNotNull, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type Deployment,
  deployments,
  deployTargets,
  environments,
  projects,
  runs,
} from "@/lib/db/schema";
import { pgErrorCode } from "@/lib/domains/errors";
import { userIdByEmail } from "@/lib/run-progress";
import { isInAudience } from "./access";
import { announceChat } from "./announce";
import { insertDeployMessage } from "./store";
import type { StoredChatSystem } from "./types";

// The result of a deploy as a message in its project's channel. It follows a
// result that is stored already: nothing here may delay or fail a deploy, so
// nobody waits for it, and what goes wrong is logged and left to the next look
// of the minute job.

/** How old a result may be and still be news: no history after an update. */
const MISSED_WITHIN_MS = 60 * 60 * 1000;

const FINAL = ["success", "failed"] as const satisfies Deployment["status"][];

/** What ends by itself takes seconds; longer, and the database is gone. */
const LIMIT_MS = 60 * 1000;
/** So many connections of the pool may hang on posts; deploys need the rest. */
const MAX_HANGING = 3;
/** So many posts wait at once. The minute job finds the others. */
const MAX_WAITING = 100;

/**
 * Posts the result of this deployment, once however often it is called. A
 * failure is always posted, a success unless the environment is for
 * development. That one is marked as well: the minute job does not look at it
 * again, and a kind changed later does not bring it back. What was canceled
 * before it started has no result. Never fails.
 *
 * One at a time in this process: while chat is stuck, all that wait for it
 * hold one connection of the pool, and deploys have the others. With too many
 * waiting already it is left to the minute job.
 */
export function postDeployResult(deploymentId: string): Promise<void> {
  if (waiting >= MAX_WAITING) return Promise.resolve();
  waiting += 1;
  last = last
    .then(() => withinLimit(() => post(deploymentId)))
    // Or nothing would be posted any more until a restart.
    .catch((error) => logFailure("posting", error))
    .finally(() => {
      waiting -= 1;
    });
  return last;
}
let last: Promise<void> = Promise.resolve();
let waiting = 0;

/**
 * Waits for `work`, which logs its own failure, but not forever: a connection
 * may be dead without anybody noticing. The work is not stopped and may still
 * end; a deploy is posted once however late that is. Does nothing while too
 * much hangs already.
 */
async function withinLimit(work: () => Promise<void>): Promise<void> {
  if (hanging >= MAX_HANGING) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<"late">((resolve) => {
    timer = setTimeout(resolve, LIMIT_MS, "late");
  });
  const running = work();
  const outcome = await Promise.race([running, limit]).finally(() =>
    clearTimeout(timer)
  );
  if (outcome !== "late") return;
  hanging += 1;
  const end = () => {
    hanging -= 1;
  };
  void running.then(end, end);
  logFailure("posting", new DOMException("No end in sight", "TimeoutError"));
}
let hanging = 0;

async function post(deploymentId: string): Promise<void> {
  try {
    const found = await readResult(deploymentId);
    if (!found) return;
    const { deployment, environment, project, run } = found;
    const { status, startedAt, chatPostedAt, tag, trigger } = deployment;
    const result = FINAL.find((final) => final === status);
    if (!(result && startedAt) || chatPostedAt) return;
    if (result === "success" && environment.kind === "dev") {
      await markDone(deploymentId);
      return;
    }

    const startedBy = await starterOf(run, trigger);
    const channel = {
      kind: "project",
      projectId: project.id,
      memberIds: [],
    } as const;
    const starterId = startedBy?.userId ?? null;
    const row = await insertDeployMessage({
      deploymentId,
      projectId: project.id,
      body: [environment.name, found.component, tag].join(" · "),
      system: {
        type: "deploy",
        result,
        rollback: trigger === "rollback",
        environment: environment.name,
        component: found.component,
        version: tag,
        startedBy,
        runId: run.id,
      },
      followerId:
        starterId && (await isInAudience(starterId, channel))
          ? starterId
          : null,
    });
    if (!row) return;
    announceChat({
      conversation: { ...channel, id: row.conversationId },
      message: row,
      change: "created",
      affects: { exceptAuthor: null },
    });
  } catch (error) {
    logFailure(`of deployment ${deploymentId}`, error);
  }
}

async function readResult(deploymentId: string) {
  const [found] = await db
    .select({
      deployment: deployments,
      component: deployTargets.componentKey,
      environment: {
        name: environments.name,
        kind: environments.kind,
      },
      project: { id: projects.id },
      run: {
        id: runs.id,
        userId: runs.userId,
        triggeredBy: runs.triggeredBy,
      },
    })
    .from(deployments)
    .innerJoin(deployTargets, eq(deployTargets.id, deployments.targetId))
    .innerJoin(environments, eq(environments.id, deployments.environmentId))
    .innerJoin(projects, eq(projects.id, environments.projectId))
    .innerJoin(runs, eq(runs.id, deployments.runId))
    .where(eq(deployments.id, deploymentId));
  return found;
}

/**
 * Whoever pressed the button; else the account with the email of the commit,
 * as the bell picks it, or that email or the forge's login as it is. An
 * account is stored without its name, which must not outlive it.
 */
async function starterOf(
  {
    userId,
    triggeredBy,
  }: { userId: string | null; triggeredBy: string | null },
  trigger: Deployment["trigger"]
): Promise<StoredChatSystem["startedBy"]> {
  if (userId) return { userId, name: null };
  if (triggeredBy) {
    const matched = await userIdByEmail(triggeredBy);
    return { userId: matched, name: matched ? null : triggeredBy };
  }
  // Only a person does the others: their account is deleted.
  return trigger === "auto" ? null : { userId: null, name: null };
}

/** Waits for nobody: what deletes the deployment may be undone, or slow. */
async function markDone(deploymentId: string): Promise<void> {
  const free = db
    .select({ id: deployments.id })
    .from(deployments)
    .where(
      and(eq(deployments.id, deploymentId), isNull(deployments.chatPostedAt))
    )
    .for("no key update", { skipLocked: true });
  await db
    .update(deployments)
    .set({ chatPostedAt: new Date() })
    .where(eq(deployments.id, free));
}

let looking = false;

/**
 * Posts the results of the last hour that nobody was done with: the process
 * stopped, or chat could not be written to. One look at a time, one result
 * after the other. Never fails.
 */
export async function postMissedDeployResults(now: Date): Promise<void> {
  if (looking) return;
  looking = true;
  try {
    let missed: { id: string }[] = [];
    await withinLimit(async () => {
      try {
        missed = await listMissed(now);
      } catch (error) {
        logFailure("catch-up", error);
      }
    });
    for (const { id } of missed) await postDeployResult(id);
  } catch (error) {
    logFailure("catch-up", error);
  } finally {
    looking = false;
  }
}

const listMissed = (now: Date) =>
  db
    .select({ id: deployments.id })
    .from(deployments)
    .where(
      and(
        isNull(deployments.chatPostedAt),
        gt(deployments.finishedAt, new Date(now.getTime() - MISSED_WITHIN_MS)),
        inArray(deployments.status, [...FINAL]),
        // Canceled before it started.
        isNotNull(deployments.startedAt)
      )
    )
    .orderBy(asc(deployments.finishedAt));

// Never the message of an error: a database one repeats its query's values.
function logFailure(what: string, error: unknown): void {
  const name = error instanceof Error ? error.name : "unknown";
  console.error(`Chat message ${what} failed:`, pgErrorCode(error) ?? name);
}
