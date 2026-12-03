import {
  and,
  count,
  desc,
  eq,
  gte,
  like,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { type OrgScope, requireOrgPermissionIn } from "@/lib/access-scope";
import { type ActivityArea, actionPrefixes } from "@/lib/activity-areas";
import { requireSession } from "@/lib/auth-session";
import { db } from "@/lib/db";
import { activityLog, users } from "@/lib/db/schema";
import { normalizeOrgRole } from "@/lib/permissions";
import { APP_TIMEZONE } from "@/lib/timezone";
import { badRequest } from "@/server/errors";

export type ActivityRow = {
  id: string;
  action: string;
  data: Record<string, string | number>;
  actorId: string | null;
  actorName: string | null;
  actorImage: string | null;
  createdAt: Date;
};

/** The org-wide activity feed, newest first (the Activity page). */
export async function listActivity(limit = 100): Promise<ActivityRow[]> {
  const session = await requireSession();
  return listActivityFor(
    { orgRole: normalizeOrgRole(session.user.role) },
    limit
  );
}

// The most one read returns: the route's cap on the page's `limit`.
export const ACTIVITY_MAX_LIMIT = 500;

/**
 * The activity feed for an explicit scope (the page's session role, or the
 * assistant worker's scope): only the job role decides.
 * `limit` is clamped to 1..ACTIVITY_MAX_LIMIT; a non-number takes the page's
 * 100.
 */
export async function listActivityFor(
  scope: OrgScope,
  limit: number
): Promise<ActivityRow[]> {
  requireOrgPermissionIn(scope, { audit: ["read"] });
  const rows = Number.isFinite(limit) ? Math.trunc(limit) : 100;
  return selectActivity(Math.min(Math.max(1, rows), ACTIVITY_MAX_LIMIT));
}

/** How many activity entries were logged at or after `since`. */
export async function countActivitySinceFor(
  scope: OrgScope,
  since: Date
): Promise<number> {
  requireOrgPermissionIn(scope, { audit: ["read"] });
  const [row] = await db
    .select({ total: count() })
    .from(activityLog)
    .where(gte(activityLog.createdAt, since));
  return row?.total ?? 0;
}

async function selectActivity(limit: number): Promise<ActivityRow[]> {
  try {
    const rows = await db
      .select({
        id: activityLog.id,
        action: activityLog.action,
        data: activityLog.data,
        actorId: activityLog.actorId,
        actorName: users.name,
        actorImage: users.image,
        createdAt: activityLog.createdAt,
      })
      .from(activityLog)
      .leftJoin(users, eq(users.id, activityLog.actorId))
      .orderBy(desc(activityLog.createdAt))
      .limit(limit);
    return rows as ActivityRow[];
  } catch (error) {
    console.error("Failed to list activity:", error);
    return [];
  }
}

/** The Activity page's filters and position in the feed. */
export type ActivityPageQuery = {
  /** Opaque: the `nextCursor` of the previous page. */
  cursor?: string;
  actorId?: string;
  area?: ActivityArea;
  /** Inclusive calendar days (YYYY-MM-DD) in the app's time zone. */
  from?: string;
  to?: string;
  limit?: number;
};

export type ActivityPage = {
  items: ActivityRow[];
  nextCursor: string | null;
  /** Events matching the filters; only on the first page (no cursor). */
  total: number | null;
};

export const ACTIVITY_PAGE_SIZE = 50;
const ACTIVITY_PAGE_MAX = 100;

// The cursor is the last row's (created_at, id), with created_at printed by
// to_char to the microsecond: a JS Date would drop the microseconds and skip
// or repeat rows that share a millisecond, and ::text follows DateStyle.
function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id}`).toString("base64url");
}

function decodeCursor(
  cursor: string
): { createdAt: string; id: string } | null {
  const [createdAt, id] = Buffer.from(cursor, "base64url")
    .toString("utf8")
    .split("|");
  const m =
    createdAt &&
    /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?$/.exec(
      createdAt
    );
  if (
    !m ||
    !id ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  ) {
    return null;
  }
  // A timestamp that matches the shape but names no instant (February 30th,
  // hour 25) would fail the `::timestamp` cast in SQL as a 500.
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== mo - 1 ||
    date.getUTCDate() !== d ||
    h > 23 ||
    mi > 59 ||
    s > 59
  ) {
    return null;
  }
  return { createdAt, id };
}

/** The Activity page's feed for the signed-in user. */
export async function listActivityPage(
  query: ActivityPageQuery
): Promise<ActivityPage> {
  const session = await requireSession();
  return listActivityPageFor(
    { orgRole: normalizeOrgRole(session.user.role) },
    query
  );
}

/**
 * One page of the feed, newest first, keyset-paged on (created_at, id).
 * created_at is naive UTC; `from`/`to` are days in the app's time zone.
 */
export async function listActivityPageFor(
  scope: OrgScope,
  query: ActivityPageQuery
): Promise<ActivityPage> {
  requireOrgPermissionIn(scope, { audit: ["read"] });
  const limit = Math.min(
    Math.max(1, Math.trunc(query.limit ?? ACTIVITY_PAGE_SIZE)),
    ACTIVITY_PAGE_MAX
  );
  // The UTC instant a calendar day starts in the app's time zone.
  const dayStart = (day: SQL) =>
    sql`(${day}::timestamp at time zone ${APP_TIMEZONE}) at time zone 'UTC'`;
  const conditions: SQL[] = [];
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  // A cursor that doesn't decode would restart the feed at page one, and
  // "Load more" would repeat it forever: refuse it instead.
  if (query.cursor && !cursor) {
    badRequest("Invalid cursor", "invalid_cursor");
  }
  if (query.actorId) conditions.push(eq(activityLog.actorId, query.actorId));
  if (query.area) {
    const matches = actionPrefixes(query.area).map((prefix) =>
      like(activityLog.action, `${prefix}%`)
    );
    const area = or(...matches);
    if (area) conditions.push(area);
  }
  if (query.from) {
    conditions.push(
      sql`${activityLog.createdAt} >= ${dayStart(sql`${query.from}::date`)}`
    );
  }
  if (query.to) {
    conditions.push(
      sql`${activityLog.createdAt} < ${dayStart(sql`(${query.to}::date + 1)`)}`
    );
  }

  // The total counts the filters only, so it is built before the cursor
  // predicate joins the page query.
  const filters = conditions.length > 0 ? and(...conditions) : undefined;
  if (cursor) {
    conditions.push(
      sql`(${activityLog.createdAt}, ${activityLog.id}) < (${cursor.createdAt}::timestamp, ${cursor.id}::uuid)`
    );
  }

  const totalQuery = cursor
    ? Promise.resolve(null)
    : db
        .select({ total: count() })
        .from(activityLog)
        .where(filters)
        .then(([row]) => row?.total ?? 0);
  const rowsQuery = db
    .select({
      id: activityLog.id,
      action: activityLog.action,
      data: activityLog.data,
      actorId: activityLog.actorId,
      actorName: users.name,
      actorImage: users.image,
      createdAt: activityLog.createdAt,
      position: sql<string>`to_char(${activityLog.createdAt}, 'YYYY-MM-DD HH24:MI:SS.US')`,
    })
    .from(activityLog)
    .leftJoin(users, eq(users.id, activityLog.actorId))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
    .limit(limit + 1);
  const [rows, total] = await Promise.all([rowsQuery, totalQuery]);

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(({ position: _position, ...row }) => row as ActivityRow),
    nextCursor:
      rows.length > limit && last ? encodeCursor(last.position, last.id) : null,
    total,
  };
}
