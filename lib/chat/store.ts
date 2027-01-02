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
  ne,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { isBanned } from "@/lib/access";
import type { AccessScope } from "@/lib/access-scope";
import {
  openChannelsFilter,
  openConversationsFilter,
  openDirectFilter,
} from "@/lib/chat/access";
import { linksOn } from "@/lib/chat/cards";
import {
  attachFiles,
  detachFiles,
  filesOn,
  lockUnsentFiles,
} from "@/lib/chat/files";
import {
  defaultReadMarker,
  NOTHING_READ,
  unreadSince,
} from "@/lib/chat/marker";
import { plainText, shorten } from "@/lib/chat/plain-text";
import { parseChatSystem } from "@/lib/chat/system";
import type {
  ChatConversationKind,
  ChatConversationSummary,
  ChatIssueDiscussions,
  ChatMessage,
  ChatMessagePage,
  ChatPerson,
  ChatSystem,
  ChatVia,
  ReactionSummary,
  StoredChatSystem,
} from "@/lib/chat/types";
import { UNREAD_CAP } from "@/lib/chat/unread-cap";
import { parseChatVia } from "@/lib/chat/via";
import { type DbExecutor, type DbTransaction, db } from "@/lib/db";
import { one } from "@/lib/db/one";
import {
  activityLog,
  type ChatConversation,
  type ChatMessageRow,
  chatConversations,
  chatIssueLinks,
  chatMembers,
  chatMentions,
  chatMessageColumns,
  chatMessages,
  chatReactions,
  chatReadPositions,
  chatThreadFollows,
  deployments,
  issues,
  projects,
  users,
} from "@/lib/db/schema";
import { getBranding } from "@/lib/instance-branding";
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

/** The id of each account among these that is active, locked like lockUsers. */
async function lockActiveUsers(
  tx: DbTransaction,
  userIds: readonly string[]
): Promise<string[]> {
  const rows = await tx
    .select({
      id: users.id,
      banned: users.banned,
      banExpires: users.banExpires,
    })
    .from(users)
    .where(inArray(users.id, [...userIds]))
    .orderBy(users.id)
    .for("key share");
  return rows.filter((row) => !isBanned(row)).map((row) => row.id);
}

/**
 * The one direct conversation of exactly these people, made when there is
 * none; "unavailable" when one of them has no active account. Started at the
 * same moment, the later insert waits for the earlier and finds it. One with
 * a member whose account was deleted since keeps their id in its key, so
 * nobody finds it again.
 */
export async function findOrStartDirect(
  userIds: ReadonlySet<string>
): Promise<{ id: string } | "unavailable"> {
  return db.transaction(async (tx) => {
    const members = await lockActiveUsers(tx, [...userIds]);
    if (members.length !== userIds.size) return "unavailable";
    const peopleKey = members.sort().join(",");
    const [started] = await tx
      .insert(chatConversations)
      .values({ kind: "direct", peopleKey })
      .onConflictDoNothing({ target: chatConversations.peopleKey })
      .returning({ id: chatConversations.id });
    if (!started) {
      return one(
        await tx
          .select({ id: chatConversations.id })
          .from(chatConversations)
          .where(eq(chatConversations.peopleKey, peopleKey)),
        "conversation"
      );
    }
    await tx
      .insert(chatMembers)
      .values(
        members.map((userId) => ({ conversationId: started.id, userId }))
      );
    return started;
  });
}

// The default marker is a parameter of the queries on purpose: `uuidv7(...)`
// inside one is volatile, so Postgres would not use it to narrow an index scan.

/** A person by id, or the column that names the person of each row. */
export type Viewer = string | AnyColumn;

/** Written by somebody other than the viewer; a deleted account counts. */
export const byOthers = (author: AnyColumn, viewerId: Viewer) =>
  sql`${author} is distinct from ${viewerId}`;

export const positionOf = (viewerId: Viewer) =>
  and(
    eq(chatReadPositions.conversationId, chatConversations.id),
    eq(chatReadPositions.userId, viewerId)
  );

export const isDirect = eq(chatConversations.kind, "direct");

/**
 * How far the viewer has read the conversation (`chat_conversations` with its
 * `chat_read_positions`), for an index scan after it. `marker` is the default
 * of a channel; unreadSince is the same in one conversation.
 */
export const readUpTo = (marker: string) =>
  sql`coalesce(${chatReadPositions.lastReadId}, case when ${isDirect} then ${NOTHING_READ}::uuid else ${marker}::uuid end)`;

export const reply = alias(chatMessages, "reply");

/**
 * The unread replies of a followed thread (`chat_thread_follows`). Every
 * follow this app stores has a marker; the default is for one without.
 */
export const isUnreadReply = (viewerId: Viewer, marker: string) =>
  and(
    eq(reply.rootId, chatThreadFollows.rootId),
    sql`${reply.id} > coalesce(${chatThreadFollows.lastReadId}, ${marker}::uuid)`,
    isNull(reply.deletedAt),
    byOthers(reply.authorId, viewerId)
  );

export const isNotMuted = sql`${chatReadPositions.muted} is not true`;

/**
 * Per followed thread (a lateral join on `chat_thread_follows`,
 * `chat_conversations` and `chat_read_positions`): the unread replies up to
 * the cap. In a muted channel only those that mention the viewer, in a muted
 * direct conversation none.
 */
function unreadRepliesOf(viewerId: string, marker: string) {
  const found = db
    .select({ one: sql`1`.as("one") })
    .from(reply)
    .where(
      and(
        isUnreadReply(viewerId, marker),
        or(
          isNotMuted,
          and(
            not(isDirect),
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
    )
    .limit(UNREAD_CAP)
    .as("found_replies");
  return db
    .select({ unread: count().as("unread") })
    .from(found)
    .as("unread_replies");
}

/** The other members of the viewer's direct conversations, by name. */
export async function othersInDirect(
  viewerId: string
): Promise<Map<string, { person: ChatPerson; isActive: boolean }[]>> {
  const mine = alias(chatMembers, "mine");
  const rows = await db
    .select({
      conversationId: chatMembers.conversationId,
      person: personColumns,
      banned: users.banned,
      banExpires: users.banExpires,
    })
    .from(mine)
    .innerJoin(
      chatMembers,
      and(
        eq(chatMembers.conversationId, mine.conversationId),
        ne(chatMembers.userId, mine.userId)
      )
    )
    .innerJoin(users, eq(users.id, chatMembers.userId))
    .where(eq(mine.userId, viewerId))
    .orderBy(sql`lower(${users.name})`, users.id);
  const others = new Map<string, { person: ChatPerson; isActive: boolean }[]>();
  for (const row of rows) {
    const people = others.get(row.conversationId) ?? [];
    others.set(row.conversationId, people);
    people.push({ person: toPerson(row.person), isActive: !isBanned(row) });
  }
  return others;
}

/** Who a direct conversation is with; nobody for the other kinds. */
export function directDetails(
  peopleKey: string | null,
  others: { person: ChatPerson; isActive: boolean }[] = []
): Pick<ChatConversationSummary, "people" | "deletedCount" | "readOnly"> {
  if (peopleKey === null)
    return { people: [], deletedCount: 0, readOnly: null };
  return {
    people: others.map((other) => other.person),
    // The key still names everybody it was started with, the viewer included.
    deletedCount: peopleKey.split(",").length - 1 - others.length,
    readOnly: others.some((other) => other.isActive) ? null : "noOneLeft",
  };
}

/**
 * Every existing conversation the scope may open with its unread state,
 * General first, then by project name, then the direct ones, the newest
 * first. A direct one is listed once it has a message. Four queries,
 * whatever the number of conversations.
 */
export async function listOpenConversations(
  scope: AccessScope
): Promise<ChatConversationSummary[]> {
  const viewerId = scope.userId;
  const openDirect = openDirectFilter(scope);
  const marker = defaultReadMarker();
  const isRoot = and(
    eq(chatMessages.conversationId, chatConversations.id),
    isNull(chatMessages.rootId)
  );
  const isUnreadRoot = and(
    isRoot,
    isNull(chatMessages.deletedAt),
    sql`${chatMessages.id} > ${readUpTo(marker)}`,
    byOthers(chatMessages.authorId, viewerId)
  );
  const newest = db
    .select({ createdAt: chatMessages.createdAt })
    .from(chatMessages)
    // A deleted message that is still there has replies: a direct
    // conversation is not empty then, and must stay in the list.
    .where(and(isRoot, or(isDirect, isNull(chatMessages.deletedAt))))
    .orderBy(desc(chatMessages.id))
    .limit(1)
    .as("newest");
  const foundMentions = db
    .select({ one: sql`1`.as("one") })
    .from(chatMentions)
    .innerJoin(chatMessages, eq(chatMessages.id, chatMentions.messageId))
    .where(
      and(
        not(isDirect),
        eq(chatMentions.userId, viewerId),
        eq(chatMentions.conversationId, chatConversations.id),
        sql`${chatMentions.messageId} > ${readUpTo(marker)}`,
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
  // Every message of a direct conversation is for the viewer, like a mention.
  const foundDirect = db
    .select({ one: sql`1`.as("one") })
    .from(chatMessages)
    .where(and(isNotMuted, isUnreadRoot))
    .limit(UNREAD_CAP)
    .as("found_direct");
  const unreadDirect = db
    .select({ messages: count().as("messages") })
    .from(foundDirect)
    .as("unread_direct");
  // Read threads, most of them, end at this one probe. A reply is in its
  // root's conversation, so the root itself is not needed.
  const fresh = db
    .select({ conversationId: reply.conversationId })
    .from(reply)
    .where(isUnreadReply(viewerId, marker))
    .limit(1)
    .as("fresh");
  const unreadReplies = unreadRepliesOf(viewerId, marker);

  const [rows, direct, replies, others] = await Promise.all([
    db
      .select({
        id: chatConversations.id,
        kind: chatConversations.kind,
        peopleKey: chatConversations.peopleKey,
        project: { id: projects.id, key: projects.key, name: projects.name },
        muted: chatReadPositions.muted,
        lastReadId: chatReadPositions.lastReadId,
        lastMessageAt: newest.createdAt,
        mentions: unreadMentions.mentions,
        unread: sql<boolean>`${exists(
          db.select({ one: sql`1` }).from(chatMessages).where(isUnreadRoot)
        )}`,
      })
      .from(chatConversations)
      .leftJoin(projects, eq(projects.id, chatConversations.projectId))
      .leftJoin(chatReadPositions, positionOf(viewerId))
      .leftJoinLateral(newest, sql`true`)
      .crossJoinLateral(unreadMentions)
      .where(
        and(
          openConversationsFilter(scope),
          or(not(isDirect), isNotNull(newest.createdAt))
        )
      )
      .orderBy(
        desc(eq(chatConversations.kind, "general")),
        sql`lower(${projects.name})`,
        projects.key,
        desc(newest.createdAt)
      ),
    db
      .select({ id: chatConversations.id, count: unreadDirect.messages })
      .from(chatConversations)
      .leftJoin(chatReadPositions, positionOf(viewerId))
      .crossJoinLateral(unreadDirect)
      .where(openDirect ?? sql`false`),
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
    openDirect
      ? othersInDirect(viewerId)
      : (new Map() as Awaited<ReturnType<typeof othersInDirect>>),
  ]);
  const messagesIn = new Map(direct.map((d) => [d.id, d.count]));
  const repliesIn = new Map(replies.map((r) => [r.conversationId, r.count]));
  return rows.map((row) => {
    const muted = row.muted ?? false;
    return {
      id: row.id,
      kind: row.kind,
      project: row.project,
      ...directDetails(row.peopleKey, others.get(row.id)),
      muted,
      unread: row.unread && !muted,
      count: Math.min(
        UNREAD_CAP,
        row.mentions +
          (messagesIn.get(row.id) ?? 0) +
          (repliesIn.get(row.id) ?? 0)
      ),
      lastReadId: row.lastReadId,
      lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
    };
  });
}

export const personColumns = {
  id: users.id,
  name: users.name,
  image: users.image,
  statusEmoji: users.statusEmoji,
  statusText: users.statusText,
  statusExpiresAt: users.statusExpiresAt,
};

export function toPerson(row: {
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

/** Everybody with an active account but this person, by name. */
export async function listActivePeople(
  exceptId: string
): Promise<ChatPerson[]> {
  const rows = await db
    .select({
      ...personColumns,
      banned: users.banned,
      banExpires: users.banExpires,
    })
    .from(users)
    .where(ne(users.id, exceptId))
    .orderBy(sql`lower(${users.name})`, users.id);
  return rows.filter((row) => !isBanned(row)).map(toPerson);
}

/** Whether one of these accounts is active. */
export async function isAnyActive(
  userIds: readonly string[]
): Promise<boolean> {
  const rows = await db
    .select({ banned: users.banned, banExpires: users.banExpires })
    .from(users)
    .where(inArray(users.id, [...userIds]));
  return rows.some((row) => !isBanned(row));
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
 * What a message by Menara says, for the reader: who started it has their
 * present name, like an author, and its run the present link.
 */
export function asRead(
  { runId, ...said }: StoredChatSystem,
  personById: ReadonlyMap<string, ChatPerson>,
  runs: ReadonlyMap<string, string>
): ChatSystem {
  const href = runs.get(runId) ?? null;
  const userId = said.startedBy?.userId;
  if (!userId) return { ...said, href };
  const name = personById.get(userId)?.name ?? null;
  return { ...said, startedBy: { userId, name }, href };
}

/**
 * The rows as the viewer sees them, in the same order. The caller has checked
 * that the viewer may open their conversations. A deleted message has no text,
 * files, cards and reactions here, whatever is still stored of it.
 */
export async function toChatMessages(
  rows: readonly ChatMessageRow[],
  scope: AccessScope
): Promise<ChatMessage[]> {
  if (rows.length === 0) return [];
  const viewerId = scope.userId;
  const live = rows.filter((row) => !row.deletedAt).map((row) => row.id);
  const roots = rows.filter((row) => !row.rootId).map((row) => row.id);
  const threads = [...new Set(rows.map((row) => row.rootId ?? row.id))];
  const systems = new Map(
    rows.flatMap((row) => {
      const system = row.deletedAt ? null : parseChatSystem(row.system);
      return system ? [[row.id, system]] : [];
    })
  );
  const named = new Set([
    ...rows.map((row) => row.authorId),
    ...[...systems.values()].map((system) => system.startedBy?.userId ?? null),
  ]);
  const runIds = [...systems.values()].map((system) => system.runId);
  const [people, files, links, reactions, replies, follows] = await Promise.all(
    [
      listChatPeople([...named].filter((id) => id !== null)),
      filesOn(live),
      linksOn(rows, runIds, scope),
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
    ]
  );
  const personById = new Map(people.map((person) => [person.id, person]));
  const followed = new Set(follows.map((row) => row.rootId));
  const systemOf = (id: string): ChatSystem | null => {
    const system = systems.get(id);
    return system ? asRead(system, personById, links.runs) : null;
  };
  return rows.map((row) => ({
    id: row.id,
    conversationId: row.conversationId,
    rootId: row.rootId,
    nonce: row.authorId === viewerId ? row.nonce : null,
    author: (row.authorId && personById.get(row.authorId)) || null,
    isSystem: row.deploymentId !== null,
    system: systemOf(row.id),
    via: row.deletedAt ? null : parseChatVia(row.via),
    body: row.deletedAt ? null : row.body,
    files: files.get(row.id) ?? [],
    cards: links.cards.get(row.id) ?? [],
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
      .select(chatMessageColumns)
      .from(chatMessages)
      .where(and(where, edge))
      .orderBy(desc(id))
      .limit(size);
  const newer = (edge: SQL, size = limit + 1) =>
    db
      .select(chatMessageColumns)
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
  scope: AccessScope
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
  return { messages: await toChatMessages(rows, scope), ...more };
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

/** Who follows these threads, by root; one nobody follows is missing. */
export async function threadFollowers(
  rootIds: string[]
): Promise<Map<string, Set<string>>> {
  const rows = await db
    .select({
      rootId: chatThreadFollows.rootId,
      userId: chatThreadFollows.userId,
    })
    .from(chatThreadFollows)
    .where(inArray(chatThreadFollows.rootId, rootIds));
  return new Map(
    [...Map.groupBy(rows, (row) => row.rootId)].map(([rootId, follows]) => [
      rootId,
      new Set(follows.map((follow) => follow.userId)),
    ])
  );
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
  const unreadReplies = unreadRepliesOf(viewerId, defaultReadMarker());
  // With the conversation, which is its root's too: the roots are read last, and
  // only those of the page. Joined on theirs, Postgres may begin with all the
  // messages of the open conversations, far more than it expects.
  const last = db
    .select({
      id: reply.id,
      createdAt: reply.createdAt,
      conversationId: reply.conversationId,
    })
    .from(reply)
    .where(
      and(eq(reply.rootId, chatThreadFollows.rootId), isNull(reply.deletedAt))
    )
    .orderBy(desc(reply.id))
    .limit(1)
    .as("last_reply");
  const isUnread = gt(unreadReplies.unread, 0);
  const page = db
    .select({
      rootId: chatThreadFollows.rootId,
      unread: unreadReplies.unread,
      lastReplyId: sql<string>`${last.id}`.as("last_reply_id"),
      lastReplyAt: last.createdAt,
    })
    .from(chatThreadFollows)
    .crossJoinLateral(last)
    .innerJoin(chatConversations, eq(chatConversations.id, last.conversationId))
    .leftJoin(chatReadPositions, positionOf(viewerId))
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
    .limit(limit)
    .as("page");
  return db
    .select({
      root: chatMessageColumns,
      unread: page.unread,
      lastReplyId: page.lastReplyId,
      lastReplyAt: page.lastReplyAt,
    })
    .from(page)
    .innerJoin(chatMessages, eq(chatMessages.id, page.rootId))
    .orderBy(desc(gt(page.unread, 0)), desc(page.lastReplyId));
}

/** As much of a message as two lines can show. */
const DISCUSSION_CHARS = 200;

/**
 * The messages that name the issue, in the channels the scope may open. The
 * caller has checked that it may see the issue.
 */
export async function listIssueDiscussions(
  scope: AccessScope,
  issueId: string,
  before: string | undefined,
  limit: number
): Promise<ChatIssueDiscussions> {
  const rows = await db
    .select({
      messageId: chatMessages.id,
      rootId: chatMessages.rootId,
      body: chatMessages.body,
      via: chatMessages.via,
      createdAt: chatMessages.createdAt,
      conversation: { id: chatConversations.id, kind: chatConversations.kind },
      project: { id: projects.id, key: projects.key, name: projects.name },
      author: personColumns,
    })
    .from(chatIssueLinks)
    .innerJoin(chatMessages, eq(chatMessages.id, chatIssueLinks.messageId))
    .innerJoin(
      chatConversations,
      eq(chatConversations.id, chatMessages.conversationId)
    )
    .leftJoin(projects, eq(projects.id, chatConversations.projectId))
    .leftJoin(users, eq(users.id, chatMessages.authorId))
    .where(
      and(
        eq(chatIssueLinks.issueId, issueId),
        before ? lt(chatIssueLinks.messageId, before) : undefined,
        isNull(chatMessages.deletedAt),
        openChannelsFilter(scope)
      )
    )
    .orderBy(desc(chatIssueLinks.messageId))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    discussions: page.map(
      ({
        body,
        via,
        createdAt,
        conversation,
        project,
        author,
        ...message
      }) => ({
        ...message,
        conversation: { ...conversation, project },
        author: author && toPerson(author),
        via: parseChatVia(via),
        createdAt: createdAt.toISOString(),
        text: shorten(plainText(body), DISCUSSION_CHARS),
      })
    ),
    next: rows.length > limit ? (page.at(-1)?.messageId ?? null) : null,
  };
}

// Writes. Each is one transaction, and what it finds gone or deleted by then
// is its answer, not an error. Every write that adds, changes or removes a
// message locks the conversation first, for two reasons:
//  - A message's id is generated while the lock is held, so ids are in commit
//    order and no message ever appears behind a page cursor or read marker.
//  - A reply and the deletion of its root cannot miss each other, which would
//    lose the reply to the cascade.
// Sends wait for each other here: nothing slow belongs inside.
//
// Deleting an account locks its row, then every message of the account (the
// author goes null). So a write locks the accounts it involves before it
// touches a message or a row that points to one; the other order deadlocks.
// The whole order is: conversation, accounts, messages, files. Starting a direct
// conversation locks accounts first, which is no exception: it waits for no
// conversation but one that is being started too, by who has the accounts.
//
// Issues are in no order: deleting a project locks its issues and its
// conversation, either one first. So setting links never waits for an issue,
// but passes over one that is being deleted (setIssueLinks). Deleting a message
// does wait, in the cascade to its links, for whoever is deleting an issue it
// names. For its own project it has the project first (keepProject). What
// remains is accepted: issues deleted in bulk or with another project, while a
// message that names two or more of them is deleted, may each hold a link the
// other wants. Postgres then ends one of the two, and nothing is half done.

/**
 * Locks the conversation until the transaction ends; false when it is gone.
 * "key share" only keeps it from being deleted and does not hold up sends.
 */
async function lockConversation(
  tx: DbTransaction,
  conversationId: string,
  strength: "no key update" | "key share" = "no key update"
): Promise<boolean> {
  const rows = await tx
    .select({ id: chatConversations.id })
    .from(chatConversations)
    .where(eq(chatConversations.id, conversationId))
    .for(strength);
  return rows.length > 0;
}

/**
 * Waits for the conversation's project if it is being deleted, and keeps it
 * until the transaction ends; before lockConversation. For a write that waits
 * for links to issues: deleting the project may hold those, and wants the
 * conversation next.
 */
async function keepProject(
  tx: DbTransaction,
  conversationId: string
): Promise<void> {
  const ofConversation = tx
    .select({ id: chatConversations.projectId })
    .from(chatConversations)
    .where(eq(chatConversations.id, conversationId));
  await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, sql`(${ofConversation})`))
    .for("key share");
}

/**
 * Keeps these accounts from being deleted until the transaction ends, and
 * answers those that still exist. Waits for one that is being deleted.
 */
async function lockUsers(
  tx: DbTransaction,
  userIds: readonly (string | null)[]
): Promise<Set<string>> {
  const ids = userIds.filter((id) => id !== null);
  if (ids.length === 0) return new Set();
  const rows = await tx
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.id, ids))
    .orderBy(users.id)
    .for("key share");
  return new Set(rows.map((row) => row.id));
}

/** Stores the message's mentions, in the message's own conversation. */
async function insertMentions(
  tx: DbTransaction,
  { id, conversationId }: ChatMessageRow,
  userIds: readonly string[]
): Promise<void> {
  if (userIds.length === 0) return;
  await tx
    .insert(chatMentions)
    .values(
      userIds.map((userId) => ({ conversationId, messageId: id, userId }))
    )
    .onConflictDoNothing();
}

/**
 * Makes these the issues the message names. Every issue involved is locked
 * before its link is touched, like deleting one does, and one that somebody
 * else is deleting is passed over: its links go with it.
 */
async function setIssueLinks(
  tx: DbTransaction,
  messageId: string,
  issueIds: readonly string[]
): Promise<void> {
  const ofMessage = eq(chatIssueLinks.messageId, messageId);
  const stored = await tx
    .select({ issueId: chatIssueLinks.issueId })
    .from(chatIssueLinks)
    .where(ofMessage);
  const linked = new Set(stored.map((link) => link.issueId));
  const wanted = new Set(issueIds);
  const changed = [...linked.symmetricDifference(wanted)];
  if (changed.length === 0) return;
  const rows = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(inArray(issues.id, changed))
    .for("key share", { skipLocked: true });
  const locked = new Set(rows.map((row) => row.id));
  const stale = [...locked.intersection(linked)];
  const fresh = [...locked.difference(linked)];
  if (stale.length > 0) {
    await tx
      .delete(chatIssueLinks)
      .where(and(ofMessage, inArray(chatIssueLinks.issueId, stale)));
  }
  if (fresh.length > 0) {
    await tx
      .insert(chatIssueLinks)
      .values(fresh.map((issueId) => ({ messageId, issueId })));
  }
}

/** The thread's newest reply, or its newest before the given one. */
async function newestReplyId(
  tx: DbTransaction,
  rootId: string,
  before?: string
): Promise<string | undefined> {
  const [row] = await tx
    .select({ id: reply.id })
    .from(reply)
    .where(
      and(eq(reply.rootId, rootId), before ? lt(reply.id, before) : undefined)
    )
    .orderBy(desc(reply.id))
    .limit(1);
  return row?.id;
}

/**
 * Makes these people follow the thread, having read up to `lastReadId`. Who
 * follows already keeps their marker.
 */
async function followThread(
  tx: DbTransaction,
  rootId: string,
  userIds: readonly string[],
  lastReadId: string
): Promise<void> {
  if (userIds.length === 0) return;
  await tx
    .insert(chatThreadFollows)
    .values(userIds.map((userId) => ({ rootId, userId, lastReadId })))
    .onConflictDoNothing();
}

/**
 * followThread because of a reply: it is unread for them, and the older
 * thread is not.
 */
async function followFrom(
  tx: DbTransaction,
  { id, rootId }: { id: string; rootId: string },
  userIds: readonly string[]
): Promise<void> {
  if (userIds.length === 0) return;
  const before = await newestReplyId(tx, rootId, id);
  await followThread(tx, rootId, userIds, before ?? rootId);
}

const byNonce = (authorId: string, nonce: string) =>
  and(eq(chatMessages.authorId, authorId), eq(chatMessages.nonce, nonce));

/** The author's message with this nonce, in whichever conversation. */
export async function findSentMessage(
  authorId: string,
  nonce: string
): Promise<ChatMessageRow | undefined> {
  const [row] = await db
    .select(chatMessageColumns)
    .from(chatMessages)
    .where(byNonce(authorId, nonce));
  return row;
}

/**
 * Stores a message, or a reply when `replyTo` is set, and answers its row.
 * `replyTo` may be a reply itself; the new one goes under the same root. The
 * author's earlier message with this nonce is answered instead (`isNew`
 * false), whatever this one says; it may be in another conversation.
 * `readOthers`: it is a reply that marked earlier ones of others read for its
 * author. `startsFollowing`: it is their first part in the thread. A message
 * in the channel does neither.
 * `via`: an agent sent it for the author, who has seen none of it. What they
 * have read stays as it is: an existing marker is left alone, and one who
 * begins to follow the thread does so from here, like whoever it mentions.
 * `memberIds`: the members of a direct conversation, who all follow every
 * thread from its first reply on; empty in a channel.
 * `fileIds`: the author's unsent files in this conversation, in order. The
 * message is stored with all of them or, when one is not ("badFile"), not at
 * all.
 * `issueIds`: the issues it names and its author may see; none in a direct
 * conversation.
 */
export async function insertMessage(
  message: {
    conversationId: string;
    memberIds: readonly string[];
    authorId: string;
    body: string;
    nonce: string;
    replyTo?: string;
    fileIds?: readonly string[];
    issueIds?: readonly string[];
    via?: ChatVia;
  },
  mentioned: readonly string[]
): Promise<
  | {
      row: ChatMessageRow;
      isNew: boolean;
      readOthers: boolean;
      startsFollowing: boolean;
    }
  | "gone"
  | "rootDeleted"
  | "badFile"
> {
  const { conversationId, memberIds, authorId, body, nonce, replyTo } = message;
  const { fileIds = [], issueIds = [], via } = message;
  return db.transaction(async (tx) => {
    if (!(await lockConversation(tx, conversationId))) return "gone";
    const stored = () =>
      tx
        .select(chatMessageColumns)
        .from(chatMessages)
        .where(byNonce(authorId, nonce));
    const [earlier] = await stored();
    const asBefore = {
      isNew: false,
      readOthers: false,
      startsFollowing: false,
    };
    if (earlier) return { row: earlier, ...asBefore };

    let root: ChatMessageRow | undefined;
    // Who follows the thread by its first message: its author and those it
    // mentions, being part of the thread like any reply, or all members.
    let ofRoot: (string | null)[] = [];
    if (replyTo) {
      const target = tx
        .select({ id: sql`coalesce(${reply.rootId}, ${reply.id})` })
        .from(reply)
        .where(eq(reply.id, replyTo));
      [root] = await tx
        .select(chatMessageColumns)
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.id, sql`(${target})`),
            eq(chatMessages.conversationId, conversationId)
          )
        );
      if (!root) return "gone";
      if (root.deletedAt) return "rootDeleted";
      const inRoot = await tx
        .select({ userId: chatMentions.userId })
        .from(chatMentions)
        .where(eq(chatMentions.messageId, root.id));
      ofRoot = [root.authorId, ...inRoot.map((m) => m.userId), ...memberIds];
    }
    const people = await lockUsers(tx, [authorId, ...ofRoot, ...mentioned]);
    if (!people.delete(authorId)) return "gone";
    if (!(await lockUnsentFiles(tx, fileIds, { conversationId, authorId }))) {
      return "badFile";
    }

    const [row] = await tx
      .insert(chatMessages)
      .values({
        conversationId: root?.conversationId ?? conversationId,
        rootId: root?.id,
        authorId,
        body,
        nonce,
        via,
        // Not now(), which is when the transaction began to wait for the lock.
        createdAt: sql`clock_timestamp()`,
      })
      .onConflictDoNothing({
        target: [chatMessages.authorId, chatMessages.nonce],
      })
      .returning(chatMessageColumns);
    // Stored at the same moment in another conversation.
    if (!row) return { row: one(await stored(), "message"), ...asBefore };

    await attachFiles(tx, row.id, fileIds);
    if (issueIds.length > 0) await setIssueLinks(tx, row.id, issueIds);
    await insertMentions(
      tx,
      row,
      mentioned.filter((id) => people.has(id))
    );
    let readOthers = false;
    let startsFollowing = false;
    if (root) {
      await followFrom(tx, { id: row.id, rootId: root.id }, [...people]);
      const [follow] = await tx
        .select({ unreadId: reply.id })
        .from(chatThreadFollows)
        .leftJoin(reply, isUnreadReply(authorId, defaultReadMarker()))
        .where(
          and(
            eq(chatThreadFollows.rootId, root.id),
            eq(chatThreadFollows.userId, authorId)
          )
        )
        .limit(1);
      startsFollowing = !follow;
      if (via) {
        await followFrom(tx, { id: row.id, rootId: root.id }, [authorId]);
      } else {
        readOthers = !!follow?.unreadId;
        // Whoever replies has read up to their own reply.
        await tx
          .insert(chatThreadFollows)
          .values({ rootId: root.id, userId: authorId, lastReadId: row.id })
          .onConflictDoUpdate({
            target: [chatThreadFollows.rootId, chatThreadFollows.userId],
            set: { lastReadId: row.id },
          });
      }
    }
    return { row, isNew: true, readOthers, startsFollowing };
  });
}

/**
 * Stores the message about a finished deploy in the project's channel, which
 * is made if it has none, and marks the deploy as posted; null when that was
 * done before, or the project or deploy is gone. `followerId` follows its
 * thread.
 *
 * It waits for the project, the conversation and the account like a send, but
 * five seconds in all, and holds the deployment only after that and without
 * waiting for it. So nothing that changes deployments ever waits for chat, and
 * of two at once the second finds the mark. The project comes first because
 * deleting one locks it, then its deployments, then its conversation.
 */
export async function insertDeployMessage(message: {
  deploymentId: string;
  projectId: string;
  body: string;
  system: StoredChatSystem;
  followerId: string | null;
}): Promise<ChatMessageRow | null> {
  const { deploymentId, projectId, body, system, followerId } = message;
  return db.transaction(async (tx) => {
    // All of it, as the project stays locked meanwhile. It ends the
    // connection too, which the pool replaces.
    await tx.execute(sql`set local transaction_timeout = '5s'`);
    const [project] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("key share");
    if (!project) return null;
    const conversationId = await ensureProjectConversation(tx, projectId);
    if (!(await lockConversation(tx, conversationId))) return null;
    const followers = await lockUsers(tx, [followerId]);
    const isUnposted = and(
      eq(deployments.id, deploymentId),
      isNull(deployments.chatPostedAt)
    );
    // Locked only by what deletes it, which may be undone: the next minute's
    // look finds it again then.
    const [deployment] = await tx
      .select({ id: deployments.id })
      .from(deployments)
      .where(isUnposted)
      .for("no key update", { skipLocked: true });
    if (!deployment) return null;
    const [row] = await tx
      .insert(chatMessages)
      .values({
        conversationId,
        body,
        // No browser sent it.
        nonce: sql`uuidv7()`,
        deploymentId,
        system,
        createdAt: sql`clock_timestamp()`,
      })
      .onConflictDoNothing({
        target: chatMessages.deploymentId,
        where: isNotNull(chatMessages.deploymentId),
      })
      .returning(chatMessageColumns);
    if (row) await followThread(tx, row.id, [...followers], row.id);
    await tx
      .update(deployments)
      .set({ chatPostedAt: sql`now()` })
      .where(eq(deployments.id, deploymentId));
    return row ?? null;
  });
}

/** The message as it is once its conversation is locked. */
async function lockedMessage(
  tx: DbTransaction,
  { id, conversationId }: ChatMessageRow
): Promise<ChatMessageRow | "gone" | "deleted"> {
  if (!(await lockConversation(tx, conversationId))) return "gone";
  const [row] = await tx
    .select(chatMessageColumns)
    .from(chatMessages)
    .where(eq(chatMessages.id, id));
  if (!row) return "gone";
  return row.deletedAt ? "deleted" : row;
}

/**
 * Changes the text, the mentions and the issues it names (`issueIds`, as in
 * insertMessage); the same text changes nothing
 * (`changed` false).
 */
export async function updateMessage(
  message: ChatMessageRow,
  body: string,
  mentioned: readonly string[],
  issueIds: readonly string[]
): Promise<
  | {
      row: ChatMessageRow;
      changed: boolean;
      /** Whom it mentions now and did not before, and the other way round. */
      added: string[];
      dropped: string[];
    }
  | "gone"
  | "deleted"
> {
  return db.transaction(async (tx) => {
    const current = await lockedMessage(tx, message);
    if (typeof current === "string") return current;
    if (current.body === body) {
      return { row: current, changed: false, added: [], dropped: [] };
    }
    const { id, rootId, authorId } = current;
    const people = await lockUsers(tx, [authorId, ...mentioned]);
    if (!(authorId && people.delete(authorId))) return "gone";
    const row = one(
      await tx
        .update(chatMessages)
        .set({ body, editedAt: new Date() })
        .where(eq(chatMessages.id, id))
        .returning(chatMessageColumns),
      "message"
    );
    await setIssueLinks(tx, id, issueIds);
    const removed = await tx
      .delete(chatMentions)
      .where(eq(chatMentions.messageId, id))
      .returning({ userId: chatMentions.userId });
    const before = new Set(removed.map((mention) => mention.userId));
    await insertMentions(tx, row, [...people]);
    if (rootId) {
      await followFrom(tx, { id, rootId }, [...people]);
    } else {
      // Without replies there is no thread yet: the first one adds them. With
      // some, the mention itself is what is new to them.
      const newest = await newestReplyId(tx, id);
      if (newest) await followThread(tx, id, [...people], newest);
    }
    return {
      row,
      changed: true,
      added: [...people.difference(before)],
      dropped: [...before.difference(people)],
    };
  });
}

/**
 * Deletes the message. One with replies keeps its row, without text, `system`,
 * files, mentions, issues and reactions (`removed` false); it goes with its
 * last reply (`withRoot`). `deadFiles` are left for clearFiles, after the
 * commit. `activity` is recorded with it or, when that fails, neither happens.
 */
export async function removeMessage(
  message: ChatMessageRow,
  activity: typeof activityLog.$inferInsert | null
): Promise<
  | { removed: boolean; withRoot: boolean; deadFiles: string[] }
  | "gone"
  | "deleted"
> {
  return db.transaction(async (tx) => {
    // Its links go with it, also one that setIssueLinks passed over.
    await keepProject(tx, message.conversationId);
    const current = await lockedMessage(tx, message);
    if (typeof current === "string") return current;
    const { id, rootId, authorId } = current;
    // The last reply takes its deleted root with it, whose author is another.
    const [root] = rootId
      ? await tx
          .select({ authorId: chatMessages.authorId })
          .from(chatMessages)
          .where(eq(chatMessages.id, rootId))
      : [];
    await lockUsers(tx, [authorId, root?.authorId ?? null]);
    if (activity) await tx.insert(activityLog).values(activity);
    const deadFiles = await detachFiles(tx, [id]);
    await setIssueLinks(tx, id, []);
    const hasReplies = async (root: string) => {
      const found = await tx
        .select({ id: reply.id })
        .from(reply)
        .where(and(eq(reply.rootId, root), isNull(reply.deletedAt)))
        .limit(1);
      return found.length > 0;
    };
    if (!rootId && (await hasReplies(id))) {
      await tx
        .update(chatMessages)
        .set({ body: "", system: null, deletedAt: new Date() })
        .where(eq(chatMessages.id, id));
      await tx.delete(chatMentions).where(eq(chatMentions.messageId, id));
      await tx.delete(chatReactions).where(eq(chatReactions.messageId, id));
      return { removed: false, withRoot: false, deadFiles };
    }
    await tx.delete(chatMessages).where(eq(chatMessages.id, id));
    let withRoot = false;
    if (rootId && !(await hasReplies(rootId))) {
      const roots = await tx
        .delete(chatMessages)
        .where(
          and(eq(chatMessages.id, rootId), isNotNull(chatMessages.deletedAt))
        )
        .returning({ id: chatMessages.id });
      withRoot = roots.length > 0;
    }
    return { removed: true, withRoot, deadFiles };
  });
}

/** The names an Activity row keeps of a message: its author's and project's. */
export async function messageNames(
  message: ChatMessageRow,
  conversation: ChatConversation
): Promise<{ author?: string; project?: string; key?: string }> {
  const { authorId, deploymentId } = message;
  const { projectId } = conversation;
  const [[author], [project]] = await Promise.all([
    deploymentId
      ? getBranding().then(({ name }) => [{ name }])
      : authorId
        ? listChatPeople([authorId])
        : [],
    projectId
      ? db
          .select({ name: projects.name, key: projects.key })
          .from(projects)
          .where(eq(projects.id, projectId))
      : [],
  ]);
  return {
    ...(author && { author: author.name }),
    ...(project && { project: project.name, key: project.key }),
  };
}

/** The message's reactions as the viewer sees them. */
async function reactionsOf(
  messageId: string,
  viewerId: string
): Promise<ReactionSummary[]> {
  return (await reactionsOn([messageId], viewerId)).get(messageId) ?? [];
}

/** The reactions after a change, and whether it changed any. */
type ReactionChange = { reactions: ReactionSummary[]; changed: boolean };

/** Adds the reaction, once per person and emoji. */
export async function insertReaction(
  messageId: string,
  userId: string,
  emoji: string
): Promise<ReactionChange | "gone" | "deleted"> {
  const added = await db.transaction(async (tx) => {
    if (!(await lockUsers(tx, [userId])).has(userId)) return "gone";
    // The share lock waits for a delete, which clears the reactions.
    const [message] = await tx
      .select({ deletedAt: chatMessages.deletedAt })
      .from(chatMessages)
      .where(eq(chatMessages.id, messageId))
      .for("share");
    if (!message) return "gone";
    if (message.deletedAt) return "deleted";
    return tx
      .insert(chatReactions)
      .values({ messageId, userId, emoji })
      .onConflictDoNothing()
      .returning({ emoji: chatReactions.emoji });
  });
  if (typeof added === "string") return added;
  return {
    reactions: await reactionsOf(messageId, userId),
    changed: added.length > 0,
  };
}

export async function deleteReaction(
  messageId: string,
  userId: string,
  emoji: string
): Promise<ReactionChange> {
  const removed = await db
    .delete(chatReactions)
    .where(
      and(
        eq(chatReactions.messageId, messageId),
        eq(chatReactions.userId, userId),
        eq(chatReactions.emoji, emoji)
      )
    )
    .returning({ emoji: chatReactions.emoji });
  return {
    reactions: await reactionsOf(messageId, userId),
    changed: removed.length > 0,
  };
}

/**
 * The newest message `where` selects that is not after this id. A marker moves
 * to one of these: an id from elsewhere, or one ahead of its time, never marks
 * messages read that are still to come, and one deleted since marks those
 * before it.
 */
const newestUpTo = (
  tx: DbTransaction,
  where: SQL | undefined,
  messageId: string
) =>
  tx
    .select({ id: chatMessages.id })
    .from(chatMessages)
    .where(and(where, lte(chatMessages.id, messageId)))
    .orderBy(desc(chatMessages.id))
    .limit(1)
    .as("newest");

/** Where a marker stands now: without one, at the default of this kind. */
const markerOrDefault = (marker: AnyColumn, kind: ChatConversationKind) =>
  sql`coalesce(${marker}, ${unreadSince(kind)}::uuid)`;

/** What a change to one's own read state did; "gone" is the conversation. */
type OwnStateChange = "gone" | "changed" | "unchanged";

/** Marks the conversation read up to the message; never moves back. */
export async function moveReadMarker(
  { id: conversationId, kind }: Pick<ChatConversation, "id" | "kind">,
  userId: string,
  messageId: string
): Promise<OwnStateChange> {
  return db.transaction(async (tx) => {
    if (!(await lockConversation(tx, conversationId, "key share"))) {
      return "gone";
    }
    const newest = newestUpTo(
      tx,
      and(
        eq(chatMessages.conversationId, conversationId),
        isNull(chatMessages.rootId)
      ),
      messageId
    );
    const position = alias(chatReadPositions, "position");
    const [marker] = await tx
      .select({
        id: sql<string>`greatest(${newest.id}, ${markerOrDefault(position.lastReadId, kind)})`,
      })
      .from(newest)
      .leftJoin(
        position,
        and(
          eq(position.conversationId, conversationId),
          eq(position.userId, userId)
        )
      );
    if (!marker) return "unchanged";
    const moved = await tx
      .insert(chatReadPositions)
      .values({ conversationId, userId, lastReadId: marker.id })
      .onConflictDoUpdate({
        target: [chatReadPositions.conversationId, chatReadPositions.userId],
        set: { lastReadId: marker.id, updatedAt: new Date() },
        setWhere: or(
          isNull(chatReadPositions.lastReadId),
          lt(chatReadPositions.lastReadId, marker.id)
        ),
      })
      .returning({ userId: chatReadPositions.userId });
    return moved.length > 0 ? "changed" : "unchanged";
  });
}

/**
 * Marks the thread read up to the reply; never moves back. Nothing to mark
 * for somebody who does not follow it.
 */
export async function moveThreadMarker(
  root: ChatMessageRow,
  kind: ChatConversationKind,
  userId: string,
  messageId: string
): Promise<OwnStateChange> {
  return db.transaction(async (tx) => {
    if (!(await lockConversation(tx, root.conversationId, "key share"))) {
      return "gone";
    }
    const newest = newestUpTo(tx, eq(chatMessages.rootId, root.id), messageId);
    const current = markerOrDefault(chatThreadFollows.lastReadId, kind);
    const moved = await tx
      .update(chatThreadFollows)
      .set({ lastReadId: sql`greatest(${newest.id}, ${current})` })
      .from(newest)
      .where(
        and(
          eq(chatThreadFollows.rootId, root.id),
          eq(chatThreadFollows.userId, userId),
          or(
            isNull(chatThreadFollows.lastReadId),
            lt(chatThreadFollows.lastReadId, newest.id)
          )
        )
      )
      .returning({ userId: chatThreadFollows.userId });
    return moved.length > 0 ? "changed" : "unchanged";
  });
}

export async function storeMuted(
  conversationId: string,
  userId: string,
  muted: boolean
): Promise<OwnStateChange> {
  return db.transaction(async (tx) => {
    if (!(await lockConversation(tx, conversationId, "key share"))) {
      return "gone";
    }
    const set = { muted, updatedAt: new Date() };
    // Without a row it is not muted, so only muting needs to make one.
    const stored = muted
      ? await tx
          .insert(chatReadPositions)
          .values({ conversationId, userId, muted })
          .onConflictDoUpdate({
            target: [
              chatReadPositions.conversationId,
              chatReadPositions.userId,
            ],
            set,
            setWhere: eq(chatReadPositions.muted, false),
          })
          .returning({ userId: chatReadPositions.userId })
      : await tx
          .update(chatReadPositions)
          .set(set)
          .where(
            and(
              eq(chatReadPositions.conversationId, conversationId),
              eq(chatReadPositions.userId, userId),
              eq(chatReadPositions.muted, true)
            )
          )
          .returning({ userId: chatReadPositions.userId });
    return stored.length > 0 ? "changed" : "unchanged";
  });
}
