import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import { type AccessScope, scopedProjectFilter } from "@/lib/access-scope";
import { instanceOrigin } from "@/lib/assistant/tools/links";
import { type ChatTarget, findTargets } from "@/lib/chat/targets";
import type { ChatCard, ChatDeployResult } from "@/lib/chat/types";
import { db } from "@/lib/db";
import {
  type ChatMessageRow,
  type Deployment,
  deployments,
  deployTargets,
  environments,
  issues,
  projects,
  runs,
} from "@/lib/db/schema";
import { pgErrorCode } from "@/lib/domains/errors";
import { issueKey, parseIssueKey } from "@/lib/issue-key";
import { runHref } from "@/lib/nav-path";

// What the issue keys and links in messages lead to, for one reader. The
// project's rule is part of every query, so what somebody may not see is not
// read at all and looks like what does not exist.

const MAX_CARDS = 3;

const issueColumns = {
  id: issues.id,
  number: issues.number,
  title: issues.title,
  status: issues.status,
  type: issues.type,
  jiraKey: issues.jiraKey,
  projectKey: projects.key,
};

/**
 * The issue each key names, among those the scope may see: Menara's own key
 * first, else a Jira key, like resolveIssueKeyFor. Two queries at most.
 */
async function issuesByKey(scope: AccessScope, keys: ReadonlySet<string>) {
  const parsed = [...keys].flatMap((key) => parseIssueKey(key) ?? []);
  if (parsed.length === 0) return new Map<string, never>();
  const find = (where: SQL) =>
    db
      .select(issueColumns)
      .from(issues)
      .innerJoin(projects, eq(projects.id, issues.projectId))
      .where(and(where, scopedProjectFilter(scope, issues.projectId)));
  const prefixes = sql.param(parsed.map(({ prefix }) => prefix));
  const numbers = sql.param(parsed.map(({ number }) => number));
  const [own, mirrored] = await Promise.all([
    find(
      sql`(${projects.key}, ${issues.number}) in
        (select * from unnest(${prefixes}::text[], ${numbers}::int[]))`
    ),
    find(
      sql`${issues.jiraKey} = any(${sql.param(parsed.map(({ key }) => key))}::text[])`
    ),
  ]);
  return new Map([
    ...mirrored.map((issue) => [issue.jiraKey ?? "", issue] as const),
    ...own.map((i) => [`${i.projectKey}-${i.number}`, i] as const),
  ]);
}

/**
 * How the run stands. One that was stopped before it began is stored as
 * failed. One that a newer deploy overtook has a run that succeeded, but not
 * all of it ran: that is no success here.
 */
function resultOf(
  parts: readonly Pick<Deployment, "status" | "startedAt">[]
): ChatDeployResult {
  const are = (status: Deployment["status"]) =>
    parts.filter((part) => part.status === status);
  if (are("running").length > 0) return "running";
  if (are("queued").length > 0) return "queued";
  const failed = are("failed");
  if (failed.some((part) => part.startedAt)) return "failed";
  if (failed.length > 0) return "canceled";
  return are("superseded").length > 0 ? "superseded" : "success";
}

/**
 * The runs among these that the scope may see: where each one is, and its card
 * if it is a deploy. One whose deploy target was deleted has none any more.
 */
async function runsById(
  scope: AccessScope,
  runIds: ReadonlySet<string>
): Promise<Map<string, { href: string; card: ChatCard | null }>> {
  if (runIds.size === 0) return new Map();
  const rows = await db
    .select({
      runId: runs.id,
      environment: environments.name,
      slug: environments.slug,
      projectKey: projects.key,
      component: deployTargets.componentKey,
      deployment: {
        version: deployments.tag,
        status: deployments.status,
        startedAt: deployments.startedAt,
      },
    })
    .from(runs)
    .leftJoin(deployments, eq(deployments.runId, runs.id))
    .leftJoin(deployTargets, eq(deployTargets.id, deployments.targetId))
    .innerJoin(environments, eq(environments.id, runs.environmentId))
    .innerJoin(projects, eq(projects.id, environments.projectId))
    .where(
      and(
        inArray(runs.id, [...runIds]),
        scopedProjectFilter(scope, environments.projectId)
      )
    )
    .orderBy(deployTargets.componentKey);
  return new Map(
    [...Map.groupBy(rows, (row) => row.runId)].flatMap(([runId, found]) => {
      const [run] = found;
      if (!run) return [];
      const href = runHref(`/${run.projectKey}/${run.slug}`, runId);
      const parts = found.flatMap((row) => row.deployment ?? []);
      const card: ChatCard | null =
        parts.length > 0
          ? {
              kind: "deploy",
              environment: run.environment,
              version: [...new Set(parts.map((part) => part.version))].join(
                ", "
              ),
              component: found.flatMap((row) => row.component ?? []),
              result: resultOf(parts),
              href,
            }
          : null;
      return [[runId, { href, card }] as const];
    })
  );
}

/** What messages lead to: one without cards is missing, and so is a run. */
type ChatLinks = {
  /** By message. */
  cards: Map<string, ChatCard[]>;
  /** The page of each run. */
  runs: Map<string, string>;
};

/**
 * The cards of these messages for the reader, and the links to these runs, of
 * Menara's own messages among them. Three queries at most, whatever the number
 * of messages. They are beside the point of a message, so when they cannot be
 * read there are none.
 */
export async function linksOn(
  rows: readonly ChatMessageRow[],
  runIds: readonly string[],
  scope: AccessScope
): Promise<ChatLinks> {
  try {
    const origin = instanceOrigin();
    // Chosen before anything is looked up: a hidden one leaves a gap.
    const targets = rows
      .filter((row) => !row.deletedAt && row.deploymentId === null)
      .map((row) => ({
        id: row.id,
        targets: findTargets(row.body, origin).slice(0, MAX_CARDS),
      }));
    const all = targets.flatMap((message) => message.targets);
    const [byKey, byRun] = await Promise.all([
      issuesByKey(scope, keysIn(all)),
      runsById(
        scope,
        new Set([
          ...runIds,
          ...all.flatMap((t) => (t.kind === "run" ? t.runId : [])),
        ])
      ),
    ]);
    const cardOf = (target: ChatTarget): ChatCard | null | undefined => {
      if (target.kind === "run") return byRun.get(target.runId)?.card;
      const issue = byKey.get(target.key);
      if (!issue) return;
      const { projectKey, number, title, status, type } = issue;
      return {
        kind: "issue",
        key: issueKey(issue),
        title,
        status,
        type,
        href: `/${projectKey}/issues/${number}`,
      };
    };
    const cards = new Map(
      targets.map(({ id, targets }) => {
        const cards = targets.flatMap((target) => cardOf(target) ?? []);
        // By its own key and by its Jira key it is one issue.
        return [id, [...new Map(cards.map((c) => [c.href, c])).values()]];
      })
    );
    return {
      cards,
      runs: new Map([...byRun].map(([id, { href }]) => [id, href])),
    };
  } catch (error) {
    // Never its message: a database one repeats the keys people wrote.
    const name = error instanceof Error ? error.name : "unknown";
    console.error("Chat links failed:", pgErrorCode(error) ?? name);
    return { cards: new Map(), runs: new Map() };
  }
}

const keysIn = (targets: readonly ChatTarget[]) =>
  new Set(targets.flatMap((t) => (t.kind === "issue" ? t.key : [])));

/** The issues a text names, all of them, that the scope may see. */
export async function issueIdsIn(
  body: string,
  scope: AccessScope
): Promise<string[]> {
  const keys = keysIn(findTargets(body, instanceOrigin()));
  const found = await issuesByKey(scope, keys);
  return [...new Set([...keys].flatMap((key) => found.get(key)?.id ?? []))];
}
