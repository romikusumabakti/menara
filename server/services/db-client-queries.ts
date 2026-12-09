import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  lt,
  or,
  sql,
} from "drizzle-orm";
import {
  type AccessScope,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { db } from "@/lib/db";
import {
  type DbClientSavedQuery,
  dbClientHistory,
  dbClientSavedQueries,
  users,
} from "@/lib/db/schema";
import type { StatementKind } from "@/lib/db-client/classify";
import {
  dbClientSavedQueryInvalid,
  dbClientSavedQueryLimit,
  dbClientSavedQueryReadOnly,
} from "@/lib/db-client/errors";
import { type RunOutcome, toRunOutcome } from "@/lib/db-client/outcome";
import type { ProjectPermissions } from "@/lib/permissions";
import { uuidSchema } from "@/lib/validation";
import { notFound } from "@/server/errors";
import type { RecordedRun } from "@/server/services/db-client";

// The DB client's history and saved queries (spec Goal 5), scope-taking
// like its cores (server/services/db-client) so the routes and, later, the
// MCP and Assistant adapters share the rules.
//
// History: every executed run of a user (runQueryFor's onRecorded hook),
// statement failures and canceled runs included, with the user's own text
// (never results). Runs that were refused before anything ran (the typed
// confirm, a busy session, no access, a teardown) are not history: nothing
// ran, and the editor still holds the text. Private to its author; kept 90
// days and the newest 500 runs per user per database, pruned on write (the
// expired runs in batches of HISTORY_PRUNE_BATCH; the list never shows them).
//
// Saved queries: their author's; `shared` ones are visible to the project's
// members who hold database:query (the same permission every route here
// asks for). Only the author edits one; an org admin may also delete a
// shared one (of someone who left), as nobody else could. A private query
// doesn't exist for anyone else (404).

export const HISTORY_RETENTION_DAYS = 90;
export const HISTORY_MAX_RUNS = 500;
// The start of a longer script is kept (textTruncated).
export const HISTORY_TEXT_LIMIT = 100_000;
export const HISTORY_PAGE = 50;
// Expired runs (anyone's) deleted per write, at most: a backlog drains over
// the next writes without one write paying for all of it.
export const HISTORY_PRUNE_BATCH = 200;
export const SAVED_QUERY_NAME_LIMIT = 200;
export const SAVED_QUERY_TEXT_LIMIT = 100_000;
const DATABASE_NAME_LIMIT = 256;
export const SAVED_QUERIES_PER_USER = 500;

const QUERY: ProjectPermissions = { database: ["query"] };

const retentionStart = sql`now() - make_interval(days => ${HISTORY_RETENTION_DAYS})`;

// --- History -----------------------------------------------------------------------

export function historyText(script: string): {
  text: string;
  truncated: boolean;
} {
  return script.length > HISTORY_TEXT_LIMIT
    ? { text: script.slice(0, HISTORY_TEXT_LIMIT), truncated: true }
    : { text: script, truncated: false };
}

/**
 * Records an executed run (runQueryFor's onRecorded) and prunes: runs past
 * 90 days (everyone's), and this user's runs on this database past the
 * newest 500.
 */
export async function recordDbClientHistory(run: RecordedRun): Promise<void> {
  const { text, truncated } = historyText(run.script);
  const same = and(
    eq(dbClientHistory.userId, run.userId),
    eq(dbClientHistory.environmentId, run.environmentId),
    eq(dbClientHistory.database, run.database)
  );
  await db.transaction(async (tx) => {
    await tx.insert(dbClientHistory).values({
      userId: run.userId,
      environmentId: run.environmentId,
      database: run.database,
      text,
      textTruncated: truncated,
      kinds: run.kinds,
      durationMs: run.durationMs,
      outcome: run.outcome,
      errorCode: run.errorCode,
      rowsAffected: run.rowsAffected,
    });
    // Rows another write is pruning are skipped, not waited for.
    const expired = tx
      .select({ id: dbClientHistory.id })
      .from(dbClientHistory)
      .where(lt(dbClientHistory.createdAt, retentionStart))
      .orderBy(asc(dbClientHistory.createdAt))
      .limit(HISTORY_PRUNE_BATCH)
      .for("update", { skipLocked: true });
    await tx
      .delete(dbClientHistory)
      .where(inArray(dbClientHistory.id, expired));
    // The newest 500 by id (uuidv7: creation order); none to cut while
    // there are fewer (the subquery is null).
    const cutoff = tx
      .select({ id: dbClientHistory.id })
      .from(dbClientHistory)
      .where(same)
      .orderBy(desc(dbClientHistory.id))
      .offset(HISTORY_MAX_RUNS - 1)
      .limit(1);
    await tx
      .delete(dbClientHistory)
      .where(and(same, lt(dbClientHistory.id, sql`(${cutoff})`)));
  });
}

export type DbClientHistoryView = {
  id: string;
  text: string;
  textTruncated: boolean;
  kinds: StatementKind[];
  durationMs: number;
  outcome: RunOutcome;
  errorCode: string | null;
  rowsAffected: number | null;
  createdAt: Date;
};

/**
 * The caller's own runs on an environment database, newest first, 50 per
 * page; `before` (an entry's id) pages to older ones.
 */
export async function listHistoryFor(
  scope: AccessScope,
  environmentId: string,
  database: string,
  before?: string
): Promise<{ entries: DbClientHistoryView[]; nextBefore: string | null }> {
  await requireProjectPermissionIn(scope, { environmentId }, QUERY);
  const rows = await db
    .select({
      id: dbClientHistory.id,
      text: dbClientHistory.text,
      textTruncated: dbClientHistory.textTruncated,
      kinds: dbClientHistory.kinds,
      durationMs: dbClientHistory.durationMs,
      outcome: dbClientHistory.outcome,
      errorCode: dbClientHistory.errorCode,
      rowsAffected: dbClientHistory.rowsAffected,
      createdAt: dbClientHistory.createdAt,
    })
    .from(dbClientHistory)
    .where(
      and(
        eq(dbClientHistory.userId, scope.userId),
        eq(dbClientHistory.environmentId, environmentId),
        eq(dbClientHistory.database, database),
        gt(dbClientHistory.createdAt, retentionStart),
        before && uuidSchema.safeParse(before).success
          ? lt(dbClientHistory.id, before)
          : undefined
      )
    )
    .orderBy(desc(dbClientHistory.id))
    .limit(HISTORY_PAGE + 1);
  const entries = rows.slice(0, HISTORY_PAGE).map((row) => ({
    ...row,
    outcome: toRunOutcome(row.outcome),
    kinds: row.kinds as StatementKind[],
  }));
  return {
    entries,
    nextBefore:
      rows.length > HISTORY_PAGE ? (entries.at(-1)?.id ?? null) : null,
  };
}

// --- Saved queries -------------------------------------------------------------------

export type SavedQueryInput = {
  environmentId: string;
  database: string | null;
  name: string;
  text: string;
  shared: boolean;
};

export type SavedQueryPatch = Partial<
  Pick<SavedQueryInput, "database" | "name" | "text" | "shared">
>;

export type SavedQueryView = {
  id: string;
  name: string;
  text: string;
  environmentId: string | null;
  database: string | null;
  shared: boolean;
  authorName: string | null;
  mine: boolean;
  canEdit: boolean;
  canDelete: boolean;
  createdAt: Date;
  updatedAt: Date;
};

/** Who may change a saved query the caller can see. */
export function savedQueryRights(
  scope: AccessScope,
  row: Pick<DbClientSavedQuery, "userId">
): { edit: boolean; delete: boolean } {
  const mine = row.userId === scope.userId;
  return { edit: mine, delete: mine || scope.orgRole === "admin" };
}

/**
 * The given fields, checked and normalized (the name trimmed); refused with
 * dbClientSavedQueryInvalid (the field and its limit).
 */
export function savedQueryFields(
  input: Partial<Pick<SavedQueryInput, "database" | "name" | "text">>
): Partial<Pick<SavedQueryInput, "database" | "name" | "text">> {
  const out: Partial<Pick<SavedQueryInput, "database" | "name" | "text">> = {};
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name || name.length > SAVED_QUERY_NAME_LIMIT) {
      throw dbClientSavedQueryInvalid("name", SAVED_QUERY_NAME_LIMIT);
    }
    out.name = name;
  }
  if (input.text !== undefined) {
    if (!input.text.trim() || input.text.length > SAVED_QUERY_TEXT_LIMIT) {
      throw dbClientSavedQueryInvalid("text", SAVED_QUERY_TEXT_LIMIT);
    }
    out.text = input.text;
  }
  if (input.database !== undefined) {
    if (
      input.database !== null &&
      (input.database.length === 0 ||
        input.database.length > DATABASE_NAME_LIMIT)
    ) {
      throw dbClientSavedQueryInvalid("database", DATABASE_NAME_LIMIT);
    }
    out.database = input.database;
  }
  return out;
}

function viewOf(
  scope: AccessScope,
  row: DbClientSavedQuery,
  authorName: string | null
): SavedQueryView {
  const rights = savedQueryRights(scope, row);
  return {
    id: row.id,
    name: row.name,
    text: row.text,
    environmentId: row.environmentId,
    database: row.database,
    shared: row.shared,
    authorName,
    mine: row.userId === scope.userId,
    canEdit: rights.edit,
    canDelete: rights.delete,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const visibleTo = (scope: AccessScope) =>
  or(
    eq(dbClientSavedQueries.userId, scope.userId),
    eq(dbClientSavedQueries.shared, true)
  );

/** The caller's saved queries in the environment's project and the shared ones. */
export async function listSavedQueriesFor(
  scope: AccessScope,
  environmentId: string
): Promise<SavedQueryView[]> {
  const { projectId } = await requireProjectPermissionIn(
    scope,
    { environmentId },
    QUERY
  );
  const rows = await db
    .select({ query: dbClientSavedQueries, authorName: users.name })
    .from(dbClientSavedQueries)
    .leftJoin(users, eq(users.id, dbClientSavedQueries.userId))
    .where(and(eq(dbClientSavedQueries.projectId, projectId), visibleTo(scope)))
    .orderBy(asc(dbClientSavedQueries.name), asc(dbClientSavedQueries.id));
  return rows.map((r) => viewOf(scope, r.query, r.authorName));
}

/** Saves a query in the environment's project (dbClientSavedQueryLimit past 500). */
export async function createSavedQueryFor(
  scope: AccessScope,
  input: SavedQueryInput,
  via?: WriteVia
): Promise<SavedQueryView> {
  const { projectId } = await requireProjectPermissionIn(
    scope,
    { environmentId: input.environmentId },
    QUERY
  );
  const fields = savedQueryFields({
    name: input.name,
    text: input.text,
    database: input.database,
  });
  // The count and the insert under one lock per user and project, so
  // parallel saves can't pass the cap together.
  const row = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`db_client_saved_queries|${scope.userId}|${projectId}`}, 0))`
    );
    const [held] = await tx
      .select({ n: count() })
      .from(dbClientSavedQueries)
      .where(
        and(
          eq(dbClientSavedQueries.projectId, projectId),
          eq(dbClientSavedQueries.userId, scope.userId)
        )
      );
    if ((held?.n ?? 0) >= SAVED_QUERIES_PER_USER) {
      throw dbClientSavedQueryLimit(SAVED_QUERIES_PER_USER);
    }
    const [inserted] = await tx
      .insert(dbClientSavedQueries)
      .values({
        userId: scope.userId,
        projectId,
        environmentId: input.environmentId,
        database: fields.database ?? null,
        name: fields.name as string,
        text: fields.text as string,
        shared: input.shared,
      })
      .returning();
    return inserted;
  });
  if (!row) throw new Error("Saving the query returned no row");
  await recordSavedQuery(scope, "created", row.id, row.name, via);
  return viewOf(scope, row, await authorNameOf(scope.userId));
}

/** One activity row per change of a saved query (the UI's and an agent's alike). */
async function recordSavedQuery(
  scope: AccessScope,
  change: "created" | "updated" | "deleted",
  id: string,
  name: string,
  via?: WriteVia
): Promise<void> {
  await recordActivity({
    actorId: scope.userId,
    action: `dbClient.savedQuery${change[0]?.toUpperCase()}${change.slice(1)}`,
    entityType: "dbClientSavedQuery",
    entityId: id,
    data: { name, ...viaActivityData(via) },
  });
}

async function authorNameOf(userId: string): Promise<string | null> {
  const [row] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.name ?? null;
}

/**
 * A saved query the caller can see: theirs or shared (else 404), in a
 * project visible to them with database:query (else 404/403).
 */
async function visibleSavedQuery(
  scope: AccessScope,
  id: string
): Promise<DbClientSavedQuery> {
  if (!uuidSchema.safeParse(id).success) notFound();
  const [row] = await db
    .select()
    .from(dbClientSavedQueries)
    .where(eq(dbClientSavedQueries.id, id))
    .limit(1);
  // Someone else's private query doesn't exist for the caller, whatever
  // their access to its project (no existence oracle by status).
  if (!row || (row.userId !== scope.userId && !row.shared)) notFound();
  await requireProjectPermissionIn(scope, { projectId: row.projectId }, QUERY);
  return row;
}

/**
 * The project a saved query belongs to, for an agent call's permission
 * pre-check; null when there is no such row. Reveals nothing by itself: the
 * cores still refuse a private query of someone else (404).
 */
export async function savedQueryProjectIdOf(
  id: string
): Promise<string | null> {
  if (!uuidSchema.safeParse(id).success) return null;
  const [row] = await db
    .select({ projectId: dbClientSavedQueries.projectId })
    .from(dbClientSavedQueries)
    .where(eq(dbClientSavedQueries.id, id))
    .limit(1);
  return row?.projectId ?? null;
}

/** Changes the caller's own saved query (dbClientSavedQueryReadOnly otherwise). */
export async function updateSavedQueryFor(
  scope: AccessScope,
  id: string,
  patch: SavedQueryPatch,
  via?: WriteVia
): Promise<SavedQueryView> {
  const row = await visibleSavedQuery(scope, id);
  if (!savedQueryRights(scope, row).edit) throw dbClientSavedQueryReadOnly();
  const fields = savedQueryFields({
    name: patch.name,
    text: patch.text,
    database: patch.database,
  });
  const [updated] = await db
    .update(dbClientSavedQueries)
    .set({
      ...fields,
      ...(patch.shared === undefined ? {} : { shared: patch.shared }),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(dbClientSavedQueries.id, row.id),
        eq(dbClientSavedQueries.userId, scope.userId)
      )
    )
    .returning();
  if (!updated) notFound();
  await recordSavedQuery(scope, "updated", updated.id, updated.name, via);
  return viewOf(scope, updated, await authorNameOf(updated.userId));
}

/** Deletes a saved query: the author's own, or a shared one by an org admin. */
export async function deleteSavedQueryFor(
  scope: AccessScope,
  id: string,
  via?: WriteVia
): Promise<{ id: string }> {
  const row = await visibleSavedQuery(scope, id);
  if (!savedQueryRights(scope, row).delete) throw dbClientSavedQueryReadOnly();
  await db.delete(dbClientSavedQueries).where(eq(dbClientSavedQueries.id, id));
  await recordSavedQuery(scope, "deleted", id, row.name, via);
  return { id };
}
