import { and, asc, eq, gt, inArray, isNotNull, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type Deployment,
  deployments,
  deployTargets,
  environments,
  projects,
  runs,
  users,
} from "@/lib/db/schema";
import { pgErrorCode } from "@/lib/domains/errors";
import { userIdByEmail } from "@/lib/run-progress";
import { isInAudience } from "./access";
import { announceChat } from "./announce";
import { insertDeployMessage, listChatPeople } from "./store";
import type { ChatSystem } from "./types";

// The result of a deploy as a message in its project's channel. It follows a
// result that is stored already: nothing here may delay or fail a deploy, so
// nobody waits for it, and what goes wrong is logged and left to the next look
// of the minute job.

/** How old a result may be and still be news: no history after an update. */
const MISSED_WITHIN_MS = 60 * 60 * 1000;

const FINAL = ["success", "failed"] as const satisfies Deployment["status"][];

/**
 * Posts the result of this deployment, once however often it is called. A
 * failure is always posted, a success unless the environment is for
 * development. That one is marked as well: the minute job does not look at it
 * again, and a kind changed later does not bring it back. What was canceled
 * before it started has no result. Never fails.
 *
 * One at a time in this process: while chat is stuck, all that wait for it
 * hold one connection of the pool, and deploys have the others.
 */
export function postDeployResult(deploymentId: string): Promise<void> {
  last = last.then(() => post(deploymentId));
  return last;
}
let last: Promise<void> = Promise.resolve();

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

    const startedBy = await starterOf(run);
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
        projectKey: project.key,
        envSlug: environment.slug,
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
        slug: environments.slug,
        kind: environments.kind,
      },
      project: { id: projects.id, key: projects.key },
      run: {
        id: runs.id,
        userId: runs.userId,
        userName: users.name,
        triggeredBy: runs.triggeredBy,
      },
    })
    .from(deployments)
    .innerJoin(deployTargets, eq(deployTargets.id, deployments.targetId))
    .innerJoin(environments, eq(environments.id, deployments.environmentId))
    .innerJoin(projects, eq(projects.id, environments.projectId))
    .innerJoin(runs, eq(runs.id, deployments.runId))
    .leftJoin(users, eq(users.id, runs.userId))
    .where(eq(deployments.id, deploymentId));
  return found;
}

/**
 * Whoever pressed the button; else the account with the email of the commit,
 * as the bell picks it, or that email or the forge's login as it is.
 */
async function starterOf(run: {
  userId: string | null;
  userName: string | null;
  triggeredBy: string | null;
}): Promise<ChatSystem["startedBy"]> {
  const { userId, userName, triggeredBy } = run;
  if (userId && userName) return { userId, name: userName };
  if (!triggeredBy) return null;
  const matched = await userIdByEmail(triggeredBy);
  const [person] = matched ? await listChatPeople([matched]) : [];
  return person
    ? { userId: person.id, name: person.name }
    : { userId: null, name: triggeredBy };
}

async function markDone(deploymentId: string): Promise<void> {
  await db
    .update(deployments)
    .set({ chatPostedAt: new Date() })
    .where(
      and(eq(deployments.id, deploymentId), isNull(deployments.chatPostedAt))
    );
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
    const missed = await db
      .select({ id: deployments.id })
      .from(deployments)
      .where(
        and(
          isNull(deployments.chatPostedAt),
          gt(
            deployments.finishedAt,
            new Date(now.getTime() - MISSED_WITHIN_MS)
          ),
          inArray(deployments.status, [...FINAL]),
          // Canceled before it started.
          isNotNull(deployments.startedAt)
        )
      )
      .orderBy(asc(deployments.finishedAt));
    for (const { id } of missed) await postDeployResult(id);
  } catch (error) {
    logFailure("catch-up", error);
  } finally {
    looking = false;
  }
}

// Never the message of an error: a database one repeats its query's values.
function logFailure(what: string, error: unknown): void {
  const name = error instanceof Error ? error.name : "unknown";
  console.error(`Chat message ${what} failed:`, pgErrorCode(error) ?? name);
}
