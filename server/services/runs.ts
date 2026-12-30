import {
  and,
  desc,
  eq,
  getTableColumns,
  gte,
  ilike,
  inArray,
  isNull,
  like,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  type AccessScope,
  accessScopeFromSession,
  projectRoleIn,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { requireSession } from "@/lib/auth-session";
import { projectIdsWhere, projectScope, requireProjectPage } from "@/lib/authz";
import { db } from "@/lib/db";
import {
  databaseBackups,
  deployments,
  environments,
  type Run,
  runKindEnum,
  runStatusEnum,
  runs,
  users,
} from "@/lib/db/schema";
import {
  autoUserColumns,
  autoUserOn,
  autoUserRef,
  autoUsers,
} from "@/lib/deploy/repository";
import {
  decodeKeysetCursor,
  encodeCursor,
  InvalidCursorError,
  type KeysetKey,
  keysetAfter,
  keysetOrderBy,
  keysetPosition,
} from "@/lib/keyset";
import { KIND_OTHER, USER_UNKNOWN } from "@/lib/runs-facets";
import type { UserRef } from "@/lib/types";
import { uuidSchema } from "@/lib/validation";
import { badRequest } from "@/server/errors";

export type RunWithUser = Run & {
  user: UserRef | null;
  /** The Menara user an auto run's `triggeredBy` resolves to (by email). */
  autoUser: UserRef | null;
};

export type ActiveRun = Pick<
  Run,
  "id" | "environmentId" | "description" | "runAt"
> & {
  // slug and project key build the run's page (`/KEY/slug/history/<id>`).
  environment: {
    id: string;
    name: string;
    slug: string;
    project: { key: string; name: string };
  } | null;
};

// Returns currently-running runs across all projects, newest first. Used by
// the global header indicator so users can see and jump back into long
// background jobs (backup/restore/mock-time) after leaving the page that
// started them. Capped at 10 — more than that is a system-health issue,
// not a UX problem.
export type EnvironmentActivity = {
  status: Run["status"];
  kind: Run["kind"];
  runAt: Date;
};

/**
 * Returns a map of {environmentId -> most recent run} so the projects list can
 * show an at-a-glance health dot per card. Uses Postgres `DISTINCT ON` —
 * cheaper than fetching the latest run per environment in N round-trips.
 */
export async function getEnvironmentsLastActivity(): Promise<
  Record<string, EnvironmentActivity>
> {
  await requireSession();
  const scope = await projectScope(environments.projectId);
  try {
    const rows = await db
      .selectDistinctOn([runs.environmentId], {
        environmentId: runs.environmentId,
        status: runs.status,
        kind: runs.kind,
        runAt: runs.runAt,
      })
      .from(runs)
      .where(
        scope
          ? inArray(
              runs.environmentId,
              db.select({ id: environments.id }).from(environments).where(scope)
            )
          : undefined
      )
      .orderBy(runs.environmentId, desc(runs.runAt));
    const map: Record<string, EnvironmentActivity> = {};
    for (const row of rows) {
      map[row.environmentId] = {
        status: row.status,
        kind: row.kind,
        runAt: row.runAt,
      };
    }
    return map;
  } catch (error) {
    console.error("Failed to fetch environment last-activity:", error);
    return {};
  }
}

export async function getActiveRuns(): Promise<ActiveRun[]> {
  await requireSession();
  return activeRunsIn(await projectIdsWhere());
}

type ProjectIdsFilter = Awaited<ReturnType<typeof projectIdsWhere>>;

async function activeRunsIn(
  projectIds: ProjectIdsFilter
): Promise<ActiveRun[]> {
  try {
    const rows = await db.query.runs.findMany({
      where: {
        status: "started",
        environment: { projectId: projectIds },
      },
      columns: {
        id: true,
        environmentId: true,
        description: true,
        runAt: true,
      },
      with: {
        environment: {
          columns: { id: true, name: true, slug: true },
          with: { project: { columns: { key: true, name: true } } },
        },
      },
      orderBy: { runAt: "desc" },
      limit: 10,
    });
    return rows as ActiveRun[];
  } catch (error) {
    console.error("Failed to fetch running runs:", error);
    return [];
  }
}

/** How long a finished run stays in the running stream's `recentlyFinished`. */
export const RECENTLY_FINISHED_MS = 30_000;
const RECENTLY_FINISHED_LIMIT = 50;

/**
 * What the running-runs stream sends: the running list, plus the ids of runs
 * that finished in the last 30 s. The stream only sends a frame when this
 * changes, and a run that starts and ends between two polls (or never makes
 * the 10-row list) leaves the running list as it was; its id arriving here
 * still changes the frame, so a client waiting for that run hears it ended.
 * Both lists are scoped to the caller's projects.
 */
export type RunningSnapshot = {
  running: ActiveRun[];
  recentlyFinished: string[];
};

export async function getRunningSnapshot(): Promise<RunningSnapshot> {
  await requireSession();
  const projectIds = await projectIdsWhere();
  const [running, recentlyFinished] = await Promise.all([
    activeRunsIn(projectIds),
    recentlyFinishedIn(projectIds),
  ]);
  return { running, recentlyFinished };
}

async function recentlyFinishedIn(
  projectIds: ProjectIdsFilter
): Promise<string[]> {
  try {
    const rows = await db.query.runs.findMany({
      where: {
        status: { ne: "started" },
        completedAt: { gte: new Date(Date.now() - RECENTLY_FINISHED_MS) },
        environment: { projectId: projectIds },
      },
      columns: { id: true },
      orderBy: { completedAt: "desc" },
      limit: RECENTLY_FINISHED_LIMIT,
    });
    return rows.map((row) => row.id);
  } catch (error) {
    console.error("Failed to fetch recently finished runs:", error);
    return [];
  }
}

export async function getEnvironmentRuns(
  environmentId: string
): Promise<RunWithUser[]> {
  await requireProjectPage({ environmentId });
  try {
    const rows = await db
      .select({
        run: runs,
        userId: users.id,
        userName: users.name,
        userImage: users.image,
        ...autoUserColumns,
      })
      .from(runs)
      .leftJoin(users, eq(users.id, runs.userId))
      .leftJoinLateral(autoUsers, autoUserOn)
      .where(eq(runs.environmentId, environmentId))
      .orderBy(desc(runs.runAt));
    return rows.map((r) => ({
      ...r.run,
      user:
        r.userId && r.userName
          ? { id: r.userId, name: r.userName, image: r.userImage }
          : null,
      autoUser: autoUserRef(r),
    }));
  } catch (error) {
    console.error(
      `Failed to fetch runs for environment ${environmentId}:`,
      error
    );
    return [];
  }
}

const RUNS_PAGE_LIMIT = 50;
const RUNS_PAGE_MAX = 200;

export type RunsPageQuery = {
  cursor?: string;
  limit?: number;
  /** Case-insensitive match on the description. */
  q?: string;
  /** Run kinds; `other` matches runs without a recorded kind. */
  kinds?: string[];
  statuses?: Run["status"][];
  /** User ids; `__unknown` matches runs with neither a user nor an auto-deploy user. */
  users?: string[];
};

/** A history row: a run without its log (`output`), which can be large. */
export type RunPageRow = Omit<RunWithUser, "output">;

export type RunsPageFacets = {
  users: { id: string; name: string }[];
  hasUnknownUser: boolean;
  kinds: string[];
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One page of an environment's run history, newest first, with the filters
 * applied in SQL. Same access check as getEnvironmentRuns. `total` is counted
 * on the first page only; `facets` (users and kinds over the whole
 * environment, not the filtered set) likewise.
 */
export type RunsPage = {
  rows: RunPageRow[];
  total: number | null;
  nextCursor: string | null;
  facets: RunsPageFacets | null;
};

export async function listEnvironmentRunsPage(
  environmentId: string,
  query: RunsPageQuery = {}
): Promise<RunsPage> {
  return listEnvironmentRunsPageFor(
    await accessScopeFromSession(),
    environmentId,
    query
  );
}

/** listEnvironmentRunsPage for a scope (the session's, or an agent's). */
export async function listEnvironmentRunsPageFor(
  scope: AccessScope,
  environmentId: string,
  query: RunsPageQuery = {}
): Promise<RunsPage> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { project: ["read"] }
  );

  // The user a run shows under: its own, else the Menara user its auto-deploy
  // trigger resolves to (see autoUsers).
  const actorId = sql<string | null>`coalesce(${users.id}, ${autoUsers.id})`;

  const conditions: SQL[] = [eq(runs.environmentId, environmentId)];
  const q = query.q?.trim();
  if (q) {
    // Escape LIKE wildcards: the search is a literal substring.
    conditions.push(
      ilike(runs.description, `%${q.replace(/[\\%_]/g, "\\$&")}%`)
    );
  }
  // Filter values arrive from the URL: junk is dropped, not a Postgres error.
  const statuses = (query.statuses ?? []).filter((s) =>
    runStatusEnum.enumValues.includes(s)
  );
  if (statuses.length) conditions.push(inArray(runs.status, statuses));
  const kinds = query.kinds ?? [];
  const kindValues = kinds.filter((k) =>
    (runKindEnum.enumValues as readonly string[]).includes(k)
  ) as (typeof runKindEnum.enumValues)[number][];
  const kindMatches = [
    kindValues.length ? inArray(runs.kind, kindValues) : undefined,
    kinds.includes(KIND_OTHER) ? isNull(runs.kind) : undefined,
  ].filter((c): c is SQL => c !== undefined);
  if (kindMatches.length) conditions.push(or(...kindMatches) as SQL);
  const userIds = (query.users ?? []).filter((u) => UUID_RE.test(u));
  const userMatches = [
    userIds.length ? inArray(actorId, userIds) : undefined,
    query.users?.includes(USER_UNKNOWN) ? sql`${actorId} is null` : undefined,
  ].filter((c): c is SQL => c !== undefined);
  if (userMatches.length) conditions.push(or(...userMatches) as SQL);
  const where = and(...conditions);

  const keys: KeysetKey[] = [
    { expr: runs.runAt, cast: "timestamp" },
    { expr: runs.id, cast: "uuid" },
  ];
  // Decoded before the try below: a bad cursor must answer 400, not an empty
  // page.
  let after: SQL | undefined;
  if (query.cursor) {
    try {
      after = keysetAfter(keys, "desc", decodeKeysetCursor(query.cursor, keys));
    } catch (error) {
      if (error instanceof InvalidCursorError) {
        badRequest("Invalid cursor", "invalid_cursor");
      }
      throw error;
    }
  }
  const limit = Math.min(
    Math.max(1, query.limit ?? RUNS_PAGE_LIMIT),
    RUNS_PAGE_MAX
  );
  const first = !query.cursor;

  try {
    const [rows, counted, facets] = await Promise.all([
      db
        .select({
          // The history list never shows a run's log; leaving it out keeps
          // pages light.
          run: runColumns,
          userId: users.id,
          userName: users.name,
          userImage: users.image,
          ...autoUserColumns,
          position: keysetPosition(keys),
        })
        .from(runs)
        .leftJoin(users, eq(users.id, runs.userId))
        .leftJoinLateral(autoUsers, autoUserOn)
        .where(after ? and(where, after) : where)
        .orderBy(...keysetOrderBy(keys, "desc"))
        .limit(limit + 1),
      first
        ? db
            .select({ count: sql<number>`count(*)::int` })
            .from(runs)
            .leftJoin(users, eq(users.id, runs.userId))
            .leftJoinLateral(autoUsers, autoUserOn)
            .where(where)
        : undefined,
      first ? runsPageFacets(environmentId) : undefined,
    ]);
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows.at(-1);
    return {
      rows: pageRows.map((r) => ({
        ...r.run,
        user:
          r.userId && r.userName
            ? { id: r.userId, name: r.userName, image: r.userImage }
            : null,
        autoUser: autoUserRef(r),
      })),
      total: counted ? Number(counted[0]?.count ?? 0) : null,
      nextCursor: hasMore && last ? encodeCursor(last.position) : null,
      facets: facets ?? null,
    };
  } catch (error) {
    // Not an empty page: in an infinite list that would end the list
    // silently mid-scroll. The caller gets the failure and can retry.
    console.error(
      `Failed to list runs page for environment ${environmentId}:`,
      error
    );
    throw error;
  }
}

const { output: _output, ...runColumns } = getTableColumns(runs);

async function runsPageFacets(environmentId: string): Promise<RunsPageFacets> {
  const [actors, kindRows] = await Promise.all([
    db
      .select({
        id: sql<string | null>`coalesce(${users.id}, ${autoUsers.id})`,
        name: sql<string | null>`coalesce(${users.name}, ${autoUsers.name})`,
      })
      .from(runs)
      .leftJoin(users, eq(users.id, runs.userId))
      .leftJoinLateral(autoUsers, autoUserOn)
      .where(eq(runs.environmentId, environmentId))
      .groupBy(
        sql`coalesce(${users.id}, ${autoUsers.id})`,
        sql`coalesce(${users.name}, ${autoUsers.name})`
      ),
    db
      .selectDistinct({
        kind: sql<string>`coalesce(${runs.kind}::text, ${KIND_OTHER}::text)`,
      })
      .from(runs)
      .where(eq(runs.environmentId, environmentId)),
  ]);
  const named = actors.flatMap((a) =>
    a.id && a.name ? [{ id: a.id, name: a.name }] : []
  );
  return {
    users: named.sort((a, b) => a.name.localeCompare(b.name)),
    hasUnknownUser: actors.some((a) => !a.id),
    kinds: kindRows.map((k) => k.kind).sort(),
  };
}

export type RunSnapshot = Pick<
  Run,
  | "id"
  | "environmentId"
  | "kind"
  | "description"
  | "status"
  | "output"
  | "errorMessage"
  | "errorCode"
  | "errorParams"
  | "triggeredBy"
  | "runAt"
  | "completedAt"
> &
  // Who ran it, as History's "By" column reads it (lib/deploy/run-actor).
  Pick<RunWithUser, "user" | "autoUser"> & {
    /** The file a backup run made (its database_backups row), else null. */
    backupFile: string | null;
    /** The tag a deploy run deployed (its deployments row), else null. */
    tag: string | null;
  };

export async function getRunSnapshot(
  runId: string
): Promise<RunSnapshot | null> {
  return getRunSnapshotFor(await accessScopeFromSession(), runId);
}

const snapshotColumns = {
  id: runs.id,
  environmentId: runs.environmentId,
  kind: runs.kind,
  description: runs.description,
  status: runs.status,
  output: runs.output,
  errorMessage: runs.errorMessage,
  errorCode: runs.errorCode,
  errorParams: runs.errorParams,
  triggeredBy: runs.triggeredBy,
  runAt: runs.runAt,
  completedAt: runs.completedAt,
};

/**
 * getRunSnapshot for an explicit scope: the run (its log in `output`) and its
 * actor when the scope holds any role on the run's project, else null.
 */
export async function getRunSnapshotFor(
  scope: AccessScope,
  runId: string
): Promise<RunSnapshot | null> {
  // Ids come from the client; a non-uuid is "not found", not a Postgres error.
  if (!uuidSchema.safeParse(runId).success) return null;
  const [row] = await db
    .select({
      run: snapshotColumns,
      userId: users.id,
      userName: users.name,
      userImage: users.image,
      ...autoUserColumns,
      backupFile: databaseBackups.fileName,
      tag: deployments.tag,
    })
    .from(runs)
    .leftJoin(users, eq(users.id, runs.userId))
    .leftJoinLateral(autoUsers, autoUserOn)
    .leftJoin(databaseBackups, eq(databaseBackups.runId, runs.id))
    .leftJoin(deployments, eq(deployments.runId, runs.id))
    .where(eq(runs.id, runId))
    // A retried backup job can record a second file for the same run: the
    // newest is the one it ended with.
    .orderBy(desc(databaseBackups.createdAt))
    .limit(1);
  if (
    !row ||
    !(await projectRoleIn(scope, { environmentId: row.run.environmentId }))
  ) {
    return null;
  }
  return {
    ...row.run,
    user:
      row.userId && row.userName
        ? { id: row.userId, name: row.userName, image: row.userImage }
        : null,
    autoUser: autoUserRef(row),
    backupFile: row.backupFile,
    tag: row.tag,
  };
}

export type KpiKind = "backup" | "restore" | "mock";

export type KpiEntry = {
  runAt: Date;
  status: Run["status"];
  errorMessage: string | null;
  errorCode: string | null;
  errorParams: Run["errorParams"];
} | null;

export type EnvironmentKpis = {
  lastBackup: KpiEntry;
  lastRestore: KpiEntry;
  lastMock: KpiEntry;
  // Aggregate over the past 7 days. successRate is null if there were no
  // completed runs (avoids "0%" looking like a failure when it's just empty).
  totalRuns7d: number;
  successRate7d: number | null;
  // Run count for the previous 7-day window (days 8-14 ago). Used to show a
  // delta indicator on the activity KPI so users see direction at a glance.
  prevTotalRuns7d: number;
  // Daily run counts for the last 7 days, oldest-to-newest. dailyRuns[6] is
  // today. Drives the sparkline; UTC day boundaries keep the bucketing
  // deterministic regardless of viewer timezone.
  dailyRuns: number[];
};

// Description prefixes set by the action layer in actions/backups.ts and
// actions/mock-time.ts. Keeping the KPI grouping derived from these
// prefixes avoids a schema migration to add a "kind" column.
const KPI_PREFIX: Record<KpiKind, string> = {
  backup: "Backup database",
  restore: "Restore database",
  mock: "Mock time",
};

async function findLatestByKind(
  environmentId: string,
  kind: KpiKind
): Promise<KpiEntry> {
  const [row] = await db
    .select({
      runAt: runs.runAt,
      status: runs.status,
      errorMessage: runs.errorMessage,
      errorCode: runs.errorCode,
      errorParams: runs.errorParams,
    })
    .from(runs)
    .where(
      and(
        eq(runs.environmentId, environmentId),
        like(runs.description, `${KPI_PREFIX[kind]}%`)
      )
    )
    .orderBy(desc(runs.runAt))
    .limit(1);
  return row ?? null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export async function getEnvironmentKpis(
  environmentId: string
): Promise<EnvironmentKpis> {
  return getEnvironmentKpisFor(await accessScopeFromSession(), environmentId);
}

/** getEnvironmentKpis for an explicit scope (the assistant worker has no session). */
export async function getEnvironmentKpisFor(
  scope: AccessScope,
  environmentId: string
): Promise<EnvironmentKpis> {
  await requireProjectPermissionIn(
    scope,
    { environmentId },
    { project: ["read"] }
  );
  // Pull 14 days so we can compute both the current 7d window (for the
  // existing total/success metrics + sparkline) and the prior 7d window
  // (for the delta indicator) in a single round-trip.
  const since14 = new Date(Date.now() - 14 * DAY_MS);

  try {
    const [lastBackup, lastRestore, lastMock, recent] = await Promise.all([
      findLatestByKind(environmentId, "backup"),
      findLatestByKind(environmentId, "restore"),
      findLatestByKind(environmentId, "mock"),
      db
        .select({ status: runs.status, runAt: runs.runAt })
        .from(runs)
        .where(
          and(eq(runs.environmentId, environmentId), gte(runs.runAt, since14))
        ),
    ]);

    // Bucket by UTC day-index relative to today. Day 0 = today, day 6 = a
    // week ago, day 13 = two weeks ago. dailyRuns is reversed at the end so
    // the sparkline reads left-to-right (oldest -> newest).
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);

    const dailyRuns = new Array(7).fill(0);
    let totalRuns7d = 0;
    let prevTotalRuns7d = 0;
    const completedCurrent: { status: Run["status"] }[] = [];

    for (const row of recent) {
      const runDay = new Date(row.runAt);
      runDay.setUTCHours(0, 0, 0, 0);
      const daysBack = Math.floor(
        (todayStart.getTime() - runDay.getTime()) / DAY_MS
      );
      if (daysBack >= 0 && daysBack <= 6) {
        dailyRuns[6 - daysBack] += 1;
        totalRuns7d += 1;
        completedCurrent.push(row);
      } else if (daysBack >= 7 && daysBack <= 13) {
        prevTotalRuns7d += 1;
      }
    }

    const completed = completedCurrent.filter((r) => r.status !== "started");
    const successes = completed.filter((r) => r.status === "success").length;
    const successRate7d =
      completed.length === 0
        ? null
        : Math.round((successes / completed.length) * 100);

    return {
      lastBackup,
      lastRestore,
      lastMock,
      totalRuns7d,
      successRate7d,
      prevTotalRuns7d,
      dailyRuns,
    };
  } catch (error) {
    console.error(
      `Failed to load KPIs for environment ${environmentId}:`,
      error
    );
    return {
      lastBackup: null,
      lastRestore: null,
      lastMock: null,
      totalRuns7d: 0,
      successRate7d: null,
      prevTotalRuns7d: 0,
      dailyRuns: new Array(7).fill(0),
    };
  }
}
