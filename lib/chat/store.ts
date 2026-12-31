import {
  type AnyColumn,
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { AccessScope } from "@/lib/access-scope";
import { openConversationsFilter } from "@/lib/chat/access";
import type {
  ChatConversationSummary,
  ChatMessage,
  ChatMessagePage,
  ChatPerson,
  ReactionSummary,
} from "@/lib/chat/types";
import { type DbExecutor, db } from "@/lib/db";
import { one } from "@/lib/db/one";
import {
  type ChatConversation,
  type ChatMessageRow,
  chatConversations,
  chatMentions,
  chatMessages,
  chatReactions,
  chatReadPositions,
  chatThreadFollows,
  projects,
  users,
} from "@/lib/db/schema";
import { activeStatus } from "@/lib/user-display";

// Message ids are uuidv7 in the order the messages were stored, so an id is
// both the page cursor and the read marker.

/**
 * The id of the project's conversation, made when there is none. Creating a
 * project calls it in the same transaction. A project made by an older app
 * version on this schema has none until ensureConversations runs.
 */
export async function ensureProjectConversation(
  tx: DbExecutor,
  projectId: string
): Promise<string> {
  await tx
    .insert(chatConversations)
    .values({ kind: "project", projectId })
    .onConflictDoNothing({ target: chatConversations.projectId });
  const conversation = one(
    await tx
      .select({ id: chatConversations.id })
      .from(chatConversations)
      .where(eq(chatConversations.projectId, projectId)),
    "conversation"
  );
  return conversation.id;
}

/**
 * Makes General and these projects' conversations where they are missing, in
 * two statements however many there are. A project deleted meanwhile is
 * skipped: the row lock waits for the delete instead of failing on the
 * foreign key.
 */
export async function ensureConversations(
  projectIds: readonly string[]
): Promise<void> {
  await db
    .insert(chatConversations)
    .values({ kind: "general" })
    .onConflictDoNothing();
  if (projectIds.length === 0) return;
  await db.execute(sql`
    insert into ${chatConversations} (kind, project_id)
    select 'project', ${projects.id} from ${projects}
    where ${inArray(projects.id, [...projectIds])}
    order by ${projects.id}
    for key share
    on conflict do nothing`);
}

const UNREAD_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The marker of somebody who has none: the smallest message id of 7 days ago.
 * A parameter on purpose: `uuidv7(...)` inside the query is volatile, so
 * Postgres would not use it to narrow an index scan.
 */
function defaultMarker(now = Date.now()): string {
  const ms = (now - UNREAD_WINDOW_MS).toString(16).padStart(12, "0");
  return `${ms.slice(0, 8)}-${ms.slice(8)}-7000-8000-000000000000`;
}

/** Written by somebody other than the viewer; a deleted account counts. */
const byOthers = (author: AnyColumn, viewerId: string) =>
  sql`${author} is distinct from ${viewerId}`;

const positionOf = (viewerId: string) =>
  and(
    eq(chatReadPositions.conversationId, chatConversations.id),
    eq(chatReadPositions.userId, viewerId)
  );

const reply = alias(chatMessages, "reply");

/**
 * Unread numbers stop here, so a long absence costs no more to count than a
 * short one. The value itself means "more than 99".
 */
const UNREAD_CAP = 100;

/** The unread replies of a followed thread (`chat_thread_follows`). */
const isUnreadReply = (viewerId: string, marker: string) =>
  and(
    eq(reply.rootId, chatThreadFollows.rootId),
    sql`${reply.id} > coalesce(${chatThreadFollows.lastReadId}, ${marker}::uuid)`,
    isNull(reply.deletedAt),
    byOthers(reply.authorId, viewerId)
  );

/**
 * Per followed thread (a lateral join on `chat_thread_follows` and
 * `chat_read_positions`): the unread replies up to the cap, in a muted
 * conversation only those that mention the viewer.
 */
function unreadRepliesOf(viewerId: string, marker: string) {
  const found = db
    .select({ one: sql`1`.as("one") })
    .from(reply)
    .where(
      and(
        isUnreadReply(viewerId, marker),
        or(
          sql`${chatReadPositions.muted} is not true`,
          exists(
            db
              .select({ one: sql`1` })
              .from(chatMentions)
              .where(
                and(
                  eq(chatMentions.messageId, reply.id),
                  eq(chatMentions.userId, viewerId)
                )
              )
          )
        )
      )
    )
    .limit(UNREAD_CAP)
    .as("found_replies");
  return db
    .select({ unread: count().as("unread") })
    .from(found)
    .as("unread_replies");
}

/**
 * Every existing conversation the scope may open with its unread state,
 * General first, then by project name. Two queries, whatever the number of
 * conversations.
 */
export async function listOpenConversations(
  scope: AccessScope
): Promise<ChatConversationSummary[]> {
  const viewerId = scope.userId;
  const marker = defaultMarker();
  const isRoot = and(
    eq(chatMessages.conversationId, chatConversations.id),
    isNull(chatMessages.rootId),
    isNull(chatMessages.deletedAt)
  );
  const afterMarker = sql`${chatMessages.id} > coalesce(${chatReadPositions.lastReadId}, ${marker}::uuid)`;
  const newest = db
    .select({ createdAt: chatMessages.createdAt })
    .from(chatMessages)
    .where(isRoot)
    .orderBy(desc(chatMessages.id))
    .limit(1)
    .as("newest");
  const foundMentions = db
    .select({ one: sql`1`.as("one") })
    .from(chatMentions)
    .innerJoin(chatMessages, eq(chatMessages.id, chatMentions.messageId))
    .where(
      and(
        eq(chatMentions.userId, viewerId),
        eq(chatMentions.conversationId, chatConversations.id),
        sql`${chatMentions.messageId} > coalesce(${chatReadPositions.lastReadId}, ${marker}::uuid)`,
        isNull(chatMessages.rootId),
        isNull(chatMessages.deletedAt),
        byOthers(chatMessages.authorId, viewerId)
      )
    )
    .limit(UNREAD_CAP)
    .as("found_mentions");
  const unreadMentions = db
    .select({ mentions: count().as("mentions") })
    .from(foundMentions)
    .as("unread_mentions");
  // Read threads, most of them, end at this one probe. A reply is in its
  // root's conversation, so the root itself is not needed.
  const fresh = db
    .select({ conversationId: reply.conversationId })
    .from(reply)
    .where(isUnreadReply(viewerId, marker))
    .limit(1)
    .as("fresh");
  const unreadReplies = unreadRepliesOf(viewerId, marker);

  const [rows, replies] = await Promise.all([
    db
      .select({
        id: chatConversations.id,
        kind: chatConversations.kind,
        project: { id: projects.id, key: projects.key, name: projects.name },
        muted: chatReadPositions.muted,
        lastReadId: chatReadPositions.lastReadId,
        lastMessageAt: newest.createdAt,
        mentions: unreadMentions.mentions,
        unread: sql<boolean>`${exists(
          db
            .select({ one: sql`1` })
            .from(chatMessages)
            .where(
              and(
                isRoot,
                afterMarker,
                byOthers(chatMessages.authorId, viewerId)
              )
            )
        )}`,
      })
      .from(chatConversations)
      .leftJoin(projects, eq(projects.id, chatConversations.projectId))
      .leftJoin(chatReadPositions, positionOf(viewerId))
      .leftJoinLateral(newest, sql`true`)
      .crossJoinLateral(unreadMentions)
      .where(openConversationsFilter(scope))
      .orderBy(
        desc(eq(chatConversations.kind, "general")),
        sql`lower(${projects.name})`,
        projects.key
      ),
    db
      .select({
        conversationId: chatConversations.id,
        count: sql`sum(${unreadReplies.unread})`.mapWith(Number),
      })
      .from(chatThreadFollows)
      .crossJoinLateral(fresh)
      .innerJoin(
        chatConversations,
        eq(chatConversations.id, fresh.conversationId)
      )
      .leftJoin(chatReadPositions, positionOf(viewerId))
      .crossJoinLateral(unreadReplies)
      .where(
        and(
          eq(chatThreadFollows.userId, viewerId),
          openConversationsFilter(scope)
        )
      )
      .groupBy(chatConversations.id),
  ]);
  const repliesIn = new Map(replies.map((r) => [r.conversationId, r.count]));
  return rows.flatMap((row) => {
    if (row.kind === "direct") return [];
    const muted = row.muted ?? false;
    return [
      {
        id: row.id,
        kind: row.kind,
        project: row.project,
        muted,
        unread: row.unread && !muted,
        count: Math.min(
          UNREAD_CAP,
          row.mentions + (repliesIn.get(row.id) ?? 0)
        ),
        lastReadId: row.lastReadId,
        lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
      },
    ];
  });
}

const personColumns = {
  id: users.id,
  name: users.name,
  image: users.image,
  statusEmoji: users.statusEmoji,
  statusText: users.statusText,
  statusExpiresAt: users.statusExpiresAt,
};

function toPerson(row: {
  id: string;
  name: string;
  image: string | null;
  statusEmoji: string | null;
  statusText: string | null;
  statusExpiresAt: Date | null;
}): ChatPerson {
  const status = activeStatus(row);
  return {
    id: row.id,
    name: row.name,
    image: row.image,
    status: status && {
      ...status,
      expiresAt: status.expiresAt?.toISOString() ?? null,
    },
  };
}

/** These people, by name. */
export async function listChatPeople(
  userIds: readonly string[]
): Promise<ChatPerson[]> {
  const rows = await db
    .select(personColumns)
    .from(users)
    .where(inArray(users.id, [...userIds]))
    .orderBy(sql`lower(${users.name})`, users.id);
  return rows.map(toPerson);
}

/** The reactions on these messages, each emoji in the order it first came. */
async function reactionsOn(
  messageIds: string[],
  viewerId: string
): Promise<Map<string, ReactionSummary[]>> {
  const rows = await db
    .select({
      messageId: chatReactions.messageId,
      emoji: chatReactions.emoji,
      userId: chatReactions.userId,
      name: users.name,
    })
    .from(chatReactions)
    .innerJoin(users, eq(users.id, chatReactions.userId))
    .where(inArray(chatReactions.messageId, messageIds))
    .orderBy(asc(chatReactions.createdAt), asc(chatReactions.userId));
  const byMessage = new Map<string, ReactionSummary[]>();
  for (const row of rows) {
    const summaries = byMessage.get(row.messageId) ?? [];
    byMessage.set(row.messageId, summaries);
    let summary = summaries.find((s) => s.emoji === row.emoji);
    if (!summary) {
      summary = { emoji: row.emoji, count: 0, mine: false, names: [] };
      summaries.push(summary);
    }
    summary.count += 1;
    summary.names.push(row.name);
    if (row.userId === viewerId) summary.mine = true;
  }
  return byMessage;
}

/** The reply summary of these roots; a root without replies is absent. */
async function repliesTo(
  rootIds: string[]
): Promise<Map<string, NonNullable<ChatMessage["replies"]>>> {
  const lastAt = max(chatMessages.createdAt);
  const rows = await db
    .select({
      rootId: chatMessages.rootId,
      count: count(),
      lastAt,
      author: personColumns,
    })
    .from(chatMessages)
    .leftJoin(users, eq(users.id, chatMessages.authorId))
    .where(
      and(
        inArray(chatMessages.rootId, rootIds),
        isNotNull(chatMessages.rootId),
        isNull(chatMessages.deletedAt)
      )
    )
    .groupBy(chatMessages.rootId, users.id)
    .orderBy(desc(lastAt));
  const byRoot = new Map<string, NonNullable<ChatMessage["replies"]>>();
  for (const row of rows) {
    if (!row.rootId) continue;
    const replies = byRoot.get(row.rootId) ?? {
      count: 0,
      // The rows come latest first.
      lastAt: row.lastAt?.toISOString() ?? null,
      authors: [],
    };
    byRoot.set(row.rootId, replies);
    replies.count += row.count;
    if (row.author && replies.authors.length < 3) {
      replies.authors.push(toPerson(row.author));
    }
  }
  return byRoot;
}

/**
 * The rows as the viewer sees them, in the same order. The caller has checked
 * that the viewer may open their conversations. A deleted message has no text
 * and no reactions here, whatever its row still holds.
 */
export async function toChatMessages(
  rows: readonly ChatMessageRow[],
  viewerId: string
): Promise<ChatMessage[]> {
  if (rows.length === 0) return [];
  const live = rows.filter((row) => !row.deletedAt).map((row) => row.id);
  const roots = rows.filter((row) => !row.rootId).map((row) => row.id);
  const threads = [...new Set(rows.map((row) => row.rootId ?? row.id))];
  const authors = [
    ...new Set(rows.flatMap((row) => (row.authorId ? [row.authorId] : []))),
  ];
  const [people, reactions, replies, follows] = await Promise.all([
    listChatPeople(authors),
    reactionsOn(live, viewerId),
    repliesTo(roots),
    db
      .select({ rootId: chatThreadFollows.rootId })
      .from(chatThreadFollows)
      .where(
        and(
          eq(chatThreadFollows.userId, viewerId),
          inArray(chatThreadFollows.rootId, threads)
        )
      ),
  ]);
  const personById = new Map(people.map((person) => [person.id, person]));
  const followed = new Set(follows.map((row) => row.rootId));
  return rows.map((row) => ({
    id: row.id,
    conversationId: row.conversationId,
    rootId: row.rootId,
    author: (row.authorId && personById.get(row.authorId)) || null,
    body: row.deletedAt ? null : row.body,
    createdAt: row.createdAt.toISOString(),
    editedAt: row.editedAt?.toISOString() ?? null,
    deleted: row.deletedAt !== null,
    reactions: reactions.get(row.id) ?? [],
    replies: replies.get(row.id) ?? null,
    following: followed.has(row.rootId ?? row.id),
  }));
}

/** At most one of the three; none asks for the newest messages. */
export type PageCursor = { before?: string; after?: string; around?: string };

type RowPage = {
  rows: ChatMessageRow[];
  hasOlder: boolean;
  hasNewer: boolean;
};

/**
 * One page of the messages `where` selects, oldest first. A cursor is a place
 * in the order, so it works for a message that was deleted since. `around`
 * includes its message and fills the page from the other side near an end.
 */
async function readPage(
  where: SQL | undefined,
  { before, after, around }: PageCursor,
  limit: number
): Promise<RowPage> {
  const { id } = chatMessages;
  const older = (edge?: SQL, size = limit + 1) =>
    db
      .select()
      .from(chatMessages)
      .where(and(where, edge))
      .orderBy(desc(id))
      .limit(size);
  const newer = (edge: SQL, size = limit + 1) =>
    db
      .select()
      .from(chatMessages)
      .where(and(where, edge))
      .orderBy(asc(id))
      .limit(size);

  if (around) {
    const [back, ahead] = await Promise.all([
      older(lte(id, around)),
      newer(gt(id, around)),
    ]);
    const aheadSize = Math.min(
      ahead.length,
      Math.max(Math.floor(limit / 2), limit - back.length)
    );
    const backSize = Math.min(back.length, limit - aheadSize);
    return {
      rows: [
        ...back.slice(0, backSize).reverse(),
        ...ahead.slice(0, aheadSize),
      ],
      hasOlder: back.length > backSize,
      hasNewer: ahead.length > aheadSize,
    };
  }
  if (after) {
    const [ahead, back] = await Promise.all([
      newer(gt(id, after)),
      older(lte(id, after), 1),
    ]);
    return {
      rows: ahead.slice(0, limit),
      hasOlder: back.length > 0,
      hasNewer: ahead.length > limit,
    };
  }
  const [back, ahead] = await Promise.all([
    older(before ? lt(id, before) : undefined),
    before ? newer(gte(id, before), 1) : [],
  ]);
  return {
    rows: back.slice(0, limit).reverse(),
    hasOlder: back.length > limit,
    hasNewer: ahead.length > 0,
  };
}

/** A page of the conversation's own messages, without replies. */
export async function readMessages(
  conversation: ChatConversation,
  cursor: PageCursor,
  limit: number,
  viewerId: string
): Promise<ChatMessagePage> {
  let { around } = cursor;
  if (around) {
    // A reply stands where its root is. An id that is not in this
    // conversation stays a place in time and tells nothing about itself.
    const [target] = await db
      .select({ rootId: chatMessages.rootId })
      .from(chatMessages)
      .where(
        and(
          eq(chatMessages.id, around),
          eq(chatMessages.conversationId, conversation.id)
        )
      )
      .limit(1);
    around = target?.rootId ?? around;
  }
  const { rows, ...more } = await readPage(
    and(
      eq(chatMessages.conversationId, conversation.id),
      isNull(chatMessages.rootId),
      // A deleted message stays only for its replies.
      or(
        isNull(chatMessages.deletedAt),
        exists(
          db
            .select({ one: sql`1` })
            .from(reply)
            .where(
              and(eq(reply.rootId, chatMessages.id), isNull(reply.deletedAt))
            )
        )
      )
    ),
    { ...cursor, around },
    limit
  );
  return { messages: await toChatMessages(rows, viewerId), ...more };
}

/** A page of a thread's replies, as rows. */
export function readReplies(
  root: ChatMessageRow,
  cursor: Pick<PageCursor, "before" | "after">,
  limit: number
): Promise<RowPage> {
  return readPage(
    and(eq(chatMessages.rootId, root.id), isNull(chatMessages.deletedAt)),
    cursor,
    limit
  );
}

/** How far the viewer read the thread; null when never, or not followed. */
export async function threadMarker(
  rootId: string,
  viewerId: string
): Promise<string | null> {
  const [follow] = await db
    .select({ lastReadId: chatThreadFollows.lastReadId })
    .from(chatThreadFollows)
    .where(
      and(
        eq(chatThreadFollows.rootId, rootId),
        eq(chatThreadFollows.userId, viewerId)
      )
    )
    .limit(1);
  return follow?.lastReadId ?? null;
}

/** Where a page of threads ends: whether that one was unread, its last reply. */
export type ThreadCursor = { unread: boolean; lastReplyId: string };

/**
 * The threads the scope follows in conversations it may open, unread ones
 * first, then by last reply. A message nobody replied to is not a thread yet.
 */
export async function listFollowedThreads(
  scope: AccessScope,
  before: ThreadCursor | null,
  limit: number
): Promise<
  {
    root: ChatMessageRow;
    unread: number;
    lastReplyId: string;
    lastReplyAt: Date;
  }[]
> {
  const viewerId = scope.userId;
  const unreadReplies = unreadRepliesOf(viewerId, defaultMarker());
  const last = db
    .select({ id: reply.id, createdAt: reply.createdAt })
    .from(reply)
    .where(
      and(eq(reply.rootId, chatThreadFollows.rootId), isNull(reply.deletedAt))
    )
    .orderBy(desc(reply.id))
    .limit(1)
    .as("last_reply");
  const isUnread = gt(unreadReplies.unread, 0);
  return db
    .select({
      root: chatMessages,
      unread: unreadReplies.unread,
      lastReplyId: last.id,
      lastReplyAt: last.createdAt,
    })
    .from(chatThreadFollows)
    .innerJoin(chatMessages, eq(chatMessages.id, chatThreadFollows.rootId))
    .innerJoin(
      chatConversations,
      eq(chatConversations.id, chatMessages.conversationId)
    )
    .leftJoin(chatReadPositions, positionOf(viewerId))
    .crossJoinLateral(last)
    .crossJoinLateral(unreadReplies)
    .where(
      and(
        eq(chatThreadFollows.userId, viewerId),
        openConversationsFilter(scope),
        before
          ? sql`(${isUnread}, ${last.id}) < (${before.unread}::boolean, ${before.lastReplyId}::uuid)`
          : undefined
      )
    )
    .orderBy(desc(isUnread), desc(last.id))
    .limit(limit);
}
