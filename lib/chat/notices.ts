import {
  and,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  not,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias, unionAll } from "drizzle-orm/pg-core";
import type { AccessScope } from "@/lib/access-scope";
import { db } from "@/lib/db";
import {
  type ChatNoticeType,
  chatConversations,
  chatMentions,
  chatMessages,
  chatNotices,
  chatReadPositions,
  chatThreadFollows,
  projects,
  users,
} from "@/lib/db/schema";
import { pgErrorCode } from "@/lib/domains/errors";
import { chatHref } from "@/lib/nav-path";
import {
  CHAT_PUSH_DELAY_MS,
  enqueueAll,
  type JobMap,
  NOTIFICATION_PUSH_ATTEMPTS,
  NOTIFICATION_PUSH_BACKOFF_MS,
} from "@/lib/queue";
import {
  accessScopesAskedTogether,
  audienceIn,
  type OpenConversation,
  openConversationsFilter,
} from "./access";
import { type BellChange, publishBellChange } from "./bus";
import { defaultReadMarker } from "./marker";
import { createRounds } from "./rounds";
import {
  byOthers,
  directDetails,
  isDirect,
  isNotMuted,
  isUnreadReply,
  listChatPeople,
  othersInDirect,
  positionOf,
  readUpTo,
  reply,
  type Viewer,
} from "./store";
import type { ChatNotice } from "./types";
import { UNREAD_CAP } from "./unread-cap";

// Team chat in the bell. A row of chat_notices says that something in a
// conversation or thread concerned the person since they last read it there.
// Whether they may still open it, and what is unread of it, is asked each time
// it is shown (and again before a push), by the rules of the sidebar. So a row
// left behind, by a read mark that came first or a message deleted since,
// shows nothing.
//
// Locks, in this order: conversation, the thread's first message, rows. Who
// deletes a conversation or thread takes its rows along and holds the first or
// second by then. What touches several rows of one person skips those that
// somebody holds.

/** Where a row stands: a conversation, or a thread in it. */
type Place = { conversationId: string; rootId: string | null };

const isPlace = ({ conversationId, rootId }: Place) =>
  and(
    eq(chatNotices.conversationId, conversationId),
    rootId ? eq(chatNotices.rootId, rootId) : isNull(chatNotices.rootId)
  );

/** What a notice is about. */
type NoticeMessage = {
  conversation: Pick<OpenConversation, "id" | "kind">;
  message: { id: string; rootId: string | null; authorId: string | null };
};

/**
 * Writes the rows of one message among these people: in a direct conversation
 * for all of them, in a channel for whom it mentions and, when it is a reply,
 * for who follows the thread. Not for its author, nor for who has read it by
 * now. One statement, whatever their number. Answers whose row it is, and
 * whether they have a device to push to.
 */
export async function noticeStatement(
  { conversation, message }: NoticeMessage,
  userIds: readonly string[]
): Promise<{ userId: string; hasDevice: boolean }[]> {
  const people = sql`${sql.param([...userIds])}::uuid[]`;
  const marker = message.rootId
    ? sql`select last_read_id from ${chatThreadFollows}
        where root_id = ${message.rootId} and user_id = person.id`
    : sql`select last_read_id from ${chatReadPositions}
        where conversation_id = ${conversation.id} and user_id = person.id`;
  let concerned = sql`true`;
  if (conversation.kind !== "direct") {
    concerned = message.rootId
      ? sql`exists (select from ${chatThreadFollows}
          where root_id = ${message.rootId} and user_id = person.id)`
      : sql`exists (select from ${chatMentions}
          where message_id = ${message.id} and user_id = person.id)`;
  }
  const rows = await db.execute<{ user_id: string; has_device: boolean }>(sql`
    with place as materialized (
      select id from ${chatConversations}
      where id = ${conversation.id} for key share
    ), thread as materialized (
      select id from ${chatMessages}
      where id = ${message.rootId} and exists (select from place)
      for key share
    ), written as (
      insert into ${chatNotices}
        (user_id, conversation_id, root_id, message_id)
      select person.id, place.id, thread.id, message.id
      from place
      left join thread on true
      join ${chatMessages} message
        on message.id = ${message.id} and message.deleted_at is null
      cross join unnest(${people}) as person (id)
      where (${message.rootId}::uuid is null or thread.id is not null)
        and person.id is distinct from ${message.authorId}::uuid
        and ${concerned}
        and not coalesce((${marker}) >= message.id, false)
      order by person.id
      on conflict (user_id, conversation_id, root_id) do update
        set message_id = greatest(chat_notices.message_id, excluded.message_id),
          updated_at = excluded.updated_at
      returning user_id
    )
    select user_id,
      exists (select from push_subscriptions device
        where device.user_id = written.user_id) as has_device
    from written`);
  return rows.map((row) => ({
    userId: row.user_id,
    hasDevice: row.has_device,
  }));
}

/** A stored message for the bells of those it concerns. */
export type NoticeInput = {
  conversation: Pick<
    OpenConversation,
    "id" | "kind" | "projectId" | "memberIds"
  >;
  message: NoticeMessage["message"];
  /** Only these people, if they are concerned at all. */
  only?: readonly string[];
  push: boolean;
};

type PushJobInput = {
  data: JobMap["chat/push"];
  options: NonNullable<Parameters<typeof enqueueAll>[1][number]["options"]>;
};

/** So long a round waits for the queue to take its pushes. */
const ENQUEUE_WAIT_MS = 3_000;

/**
 * Turns stored messages into rows, a word to the open tabs and a push, in
 * rounds (./rounds): nobody waits for it, and what fails is logged without a
 * text and lost. Who may open the conversation is read once per round, after
 * the messages were stored.
 */
export function createNoticer(deps: {
  scopes: () => Promise<Map<string, AccessScope>>;
  write: typeof noticeStatement;
  tell: (userIds: string[], change: BellChange) => Promise<void>;
  enqueue: (jobs: PushJobInput[]) => Promise<void>;
}) {
  // The queue keeps every job until Valkey is back, so it gets no more of them
  // while it owes an answer for too long.
  let overdue = 0;

  async function enqueue(jobs: PushJobInput[]): Promise<void> {
    if (jobs.length === 0 || overdue > 0) return;
    let isLate = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const taken = Promise.try(deps.enqueue, jobs)
      .catch((error: unknown) => logFailure("push", error))
      .finally(() => {
        if (isLate) overdue -= 1;
        clearTimeout(timer);
      });
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        isLate = true;
        overdue += 1;
        logFailure("push", new Error("no answer from the queue"));
        resolve();
      }, ENQUEUE_WAIT_MS);
    });
    await Promise.race([taken, late]);
  }

  return createRounds<NoticeInput>(
    async (round, limit) => {
      const scopes = await deps.scopes();
      const jobs: PushJobInput[] = [];
      const queueWritten = () => enqueue(jobs.splice(0));
      // A row that hangs must not take along the pushes of those before it.
      limit.addEventListener("abort", () => void queueWritten());
      for (const { conversation, message, only, push } of round) {
        if (limit.aborted) break;
        const audience = audienceIn(scopes, conversation);
        const people = only
          ? audience.filter((id) => only.includes(id))
          : audience;
        try {
          const written = await deps.write({ conversation, message }, people);
          // Not awaited: it gives up by itself.
          void deps.tell(
            written.map((row) => row.userId),
            bellChange(conversation.kind)
          );
          if (!push) continue;
          for (const { userId, hasDevice } of written) {
            if (hasDevice) jobs.push(pushJob(userId, conversation.id, message));
          }
        } catch (error) {
          logFailure("row", error);
        }
      }
      await queueWritten();
    },
    (error) => logFailure("round", error ?? new Error("too many waiting"))
  );
}

/** A change of rows in conversations of these kinds; null is an unknown one. */
export const bellChange = (
  ...kinds: (OpenConversation["kind"] | null)[]
): BellChange => ({
  direct: !kinds.some((kind) => kind === "general" || kind === "project"),
});

function pushJob(
  userId: string,
  conversationId: string,
  message: NoticeMessage["message"]
): PushJobInput {
  return {
    data: {
      userId,
      conversationId,
      rootId: message.rootId,
      messageId: message.id,
    },
    options: {
      jobId: `chat-${message.id}-${userId}`,
      delayMs: CHAT_PUSH_DELAY_MS,
      attempts: NOTIFICATION_PUSH_ATTEMPTS,
      backoffMs: NOTIFICATION_PUSH_BACKOFF_MS,
    },
  };
}

// Never the message of an error: a database one repeats its query's values.
function logFailure(what: string, error: unknown): void {
  const name = error instanceof Error ? error.name : "unknown";
  console.error(`Chat notice ${what} failed:`, pgErrorCode(error) ?? name);
}

/** The process's noticer. Call it once the message is committed. */
export const noticeChat = createNoticer({
  scopes: accessScopesAskedTogether,
  write: noticeStatement,
  tell: publishBellChange,
  enqueue: (jobs) => enqueueAll("chat/push", jobs),
});

/**
 * Tells these people that their rows in the conversation changed, without
 * those who can no longer open it. Never fails.
 */
export async function tellBells(
  conversation: NoticeInput["conversation"],
  userIds: readonly string[]
): Promise<void> {
  if (userIds.length === 0) return;
  try {
    const there = audienceIn(await accessScopesAskedTogether(), conversation);
    await publishBellChange(
      there.filter((id) => userIds.includes(id)),
      bellChange(conversation.kind)
    );
  } catch (error) {
    logFailure("event", error);
  }
}

/**
 * The newest unread messages that concern the viewer at the row's place, up to
 * `limit` (a lateral join on `chat_notices`, `chat_conversations`,
 * `chat_read_positions` and `chat_thread_follows`). Only one of the three
 * parts has any: mentions in a channel, messages of a direct conversation, or
 * replies of a thread. `evenMuted`: also what a mute silences.
 */
function unreadAtPlace(
  viewerId: Viewer,
  limit: number,
  { evenMuted = false } = {}
) {
  const isHeard = evenMuted ? undefined : isNotMuted;
  const marker = defaultReadMarker();
  const isConversation = isNull(chatNotices.rootId);
  const mentionsViewer = exists(
    db
      .select({ one: sql`1` })
      .from(chatMentions)
      .where(
        and(
          eq(chatMentions.messageId, reply.id),
          eq(chatMentions.userId, viewerId)
        )
      )
  );
  const mentions = db
    .select({
      id: chatMessages.id,
      authorId: chatMessages.authorId,
      isMention: sql<boolean>`true`.as("is_mention"),
    })
    .from(chatMentions)
    .innerJoin(chatMessages, eq(chatMessages.id, chatMentions.messageId))
    .where(
      and(
        isConversation,
        not(isDirect),
        eq(chatMentions.userId, viewerId),
        eq(chatMentions.conversationId, chatConversations.id),
        sql`${chatMentions.messageId} > ${readUpTo(marker)}`,
        isNull(chatMessages.rootId),
        isNull(chatMessages.deletedAt),
        byOthers(chatMessages.authorId, viewerId)
      )
    )
    .orderBy(desc(chatMentions.messageId))
    .limit(limit);
  const messages = db
    .select({
      id: chatMessages.id,
      authorId: chatMessages.authorId,
      isMention: sql<boolean>`false`.as("is_mention"),
    })
    .from(chatMessages)
    .where(
      and(
        isConversation,
        isDirect,
        isHeard,
        eq(chatMessages.conversationId, chatConversations.id),
        isNull(chatMessages.rootId),
        isNull(chatMessages.deletedAt),
        sql`${chatMessages.id} > ${readUpTo(marker)}`,
        byOthers(chatMessages.authorId, viewerId)
      )
    )
    .orderBy(desc(chatMessages.id))
    .limit(limit);
  const replies = db
    .select({
      id: reply.id,
      authorId: reply.authorId,
      isMention: sql<boolean>`${and(not(isDirect), mentionsViewer)}`.as(
        "is_mention"
      ),
    })
    .from(reply)
    .where(
      and(
        isNotNull(chatNotices.rootId),
        isUnreadReply(viewerId, marker),
        isHeard && or(isHeard, and(not(isDirect), mentionsViewer))
      )
    )
    .orderBy(desc(reply.id))
    .limit(limit);
  return unionAll(mentions, messages, replies).as("unread_at_place");
}

/** How far the viewer has read the row's thread. */
const followOf = (viewerId: Viewer) =>
  and(
    eq(chatThreadFollows.rootId, chatNotices.rootId),
    eq(chatThreadFollows.userId, viewerId)
  );

/**
 * Whether anything came at the row's place after the viewer's marker, by the
 * row alone: it spares a read one left behind the look at its messages.
 */
const hasNews = () => {
  const marker = defaultReadMarker();
  return sql`${chatNotices.messageId} > case when ${chatNotices.rootId} is null
    then ${readUpTo(marker)}
    else coalesce(${chatThreadFollows.lastReadId}, ${marker}::uuid) end`;
};

/** At most so many rows of chat in the bell's list. */
const LISTED = 10;

/** The newest of the viewer's rows that have something unread to show. */
export async function listChatNotices(
  scope: AccessScope
): Promise<ChatNotice[]> {
  const viewerId = scope.userId;
  const found = unreadAtPlace(viewerId, UNREAD_CAP);
  const unread = db
    .select({
      count: sql<number>`count(*)::int`.as("unread_count"),
      isMention: sql<boolean>`coalesce(bool_or(${found.isMention}), false)`.as(
        "has_mention"
      ),
      newestId:
        sql<string>`(array_agg(${found.id} order by ${found.id} desc))[1]`.as(
          "newest_id"
        ),
      authorIds: sql<
        (string | null)[]
      >`array_agg(${found.authorId} order by ${found.id} desc)`.as(
        "author_ids"
      ),
    })
    .from(found)
    .as("unread");
  const rows = await db
    .select({
      id: chatNotices.id,
      rootId: chatNotices.rootId,
      updatedAt: chatNotices.updatedAt,
      conversation: {
        id: chatConversations.id,
        kind: chatConversations.kind,
        peopleKey: chatConversations.peopleKey,
      },
      project: { id: projects.id, key: projects.key, name: projects.name },
      count: unread.count,
      isMention: unread.isMention,
      newestId: unread.newestId,
      authorIds: unread.authorIds,
    })
    .from(chatNotices)
    .innerJoin(
      chatConversations,
      eq(chatConversations.id, chatNotices.conversationId)
    )
    .leftJoin(projects, eq(projects.id, chatConversations.projectId))
    .leftJoin(chatReadPositions, positionOf(viewerId))
    .leftJoin(chatThreadFollows, followOf(viewerId))
    .crossJoinLateral(unread)
    .where(
      and(
        eq(chatNotices.userId, viewerId),
        openConversationsFilter(scope),
        hasNews(),
        gt(unread.count, 0)
      )
    )
    .orderBy(desc(chatNotices.updatedAt), desc(chatNotices.id))
    .limit(LISTED);
  if (rows.length === 0) return [];

  const authors = rows.map((row) => [...new Set(row.authorIds)]);
  const [people, others] = await Promise.all([
    listChatPeople([...new Set(authors.flat().filter((id) => id !== null))]),
    rows.some((row) => row.conversation.kind === "direct")
      ? othersInDirect(viewerId)
      : null,
  ]);
  const personById = new Map(people.map((person) => [person.id, person]));
  return rows.map((row, i) => {
    const { id, kind, peopleKey } = row.conversation;
    const wrote = authors[i] ?? [];
    const { people: members, deletedCount } = directDetails(
      peopleKey,
      others?.get(id)
    );
    return {
      id: row.id,
      type: noticeType(kind, row.isMention),
      href: chatHref(id, { threadId: row.rootId }),
      createdAt: row.updatedAt.toISOString(),
      conversation: {
        id,
        kind,
        project: row.project,
        people: members,
        deletedCount,
      },
      rootId: row.rootId,
      messageId: row.newestId,
      people: wrote
        .flatMap((authorId) => (authorId && personById.get(authorId)) || [])
        .slice(0, 3),
      peopleCount: wrote.length,
      count: row.count,
    };
  });
}

function noticeType(
  kind: OpenConversation["kind"],
  isMention: boolean
): ChatNoticeType {
  if (kind === "direct") return "chat_direct";
  return isMention ? "chat_mention" : "chat_reply";
}

/** How many rows listChatNotices could show; it stops counting at 100. */
export async function countChatNotices(scope: AccessScope): Promise<number> {
  const viewerId = scope.userId;
  const unread = unreadAtPlace(viewerId, 1);
  const shown = db
    .select({ id: chatNotices.id })
    .from(chatNotices)
    .innerJoin(
      chatConversations,
      eq(chatConversations.id, chatNotices.conversationId)
    )
    .leftJoin(chatReadPositions, positionOf(viewerId))
    .leftJoin(chatThreadFollows, followOf(viewerId))
    .crossJoinLateral(unread)
    .where(
      and(
        eq(chatNotices.userId, viewerId),
        openConversationsFilter(scope),
        hasNews()
      )
    )
    .limit(UNREAD_CAP)
    .as("shown");
  return db.$count(shown);
}

/**
 * What is unread for the person at this place, the newest first, how far it
 * was pushed, and for which message's job; null without a row. It does not ask
 * who may open it.
 */
export async function unreadForPush(
  userId: string,
  place: Place
): Promise<{
  pushedId: string | null;
  pushedBy: string | null;
  unread: { id: string; type: ChatNoticeType }[];
} | null> {
  const unread = unreadAtPlace(userId, UNREAD_CAP);
  const rows = await db
    .select({
      pushedId: chatNotices.pushedId,
      pushedBy: chatNotices.pushedBy,
      kind: chatConversations.kind,
      id: unread.id,
      isMention: unread.isMention,
    })
    .from(chatNotices)
    .innerJoin(
      chatConversations,
      eq(chatConversations.id, chatNotices.conversationId)
    )
    .leftJoin(chatReadPositions, positionOf(userId))
    .leftJoin(chatThreadFollows, followOf(userId))
    .crossJoinLateral(unread)
    .where(and(eq(chatNotices.userId, userId), isPlace(place)))
    .orderBy(desc(unread.id));
  const [first] = rows;
  if (!first) return null;
  return {
    pushedId: first.pushedId,
    pushedBy: first.pushedBy,
    unread: rows.map(({ id, kind, isMention }) => ({
      id,
      type: noticeType(kind, isMention),
    })),
  };
}

/**
 * Takes the push of everything up to `upTo` for the job of `messageId`, again
 * if it had it; false when another job's push covers that message, or the row
 * is gone.
 */
export async function claimPush(
  userId: string,
  place: Place,
  { messageId, upTo }: { messageId: string; upTo: string }
): Promise<boolean> {
  const claimed = await db
    .update(chatNotices)
    .set({
      pushedId: sql`greatest(${chatNotices.pushedId}, ${upTo}::uuid)`,
      pushedBy: messageId,
    })
    .where(
      and(
        eq(chatNotices.userId, userId),
        isPlace(place),
        or(
          isNull(chatNotices.pushedId),
          eq(chatNotices.pushedBy, messageId),
          sql`${chatNotices.pushedId} < ${messageId}::uuid`
        )
      )
    )
    .returning({ id: chatNotices.id });
  return claimed.length > 0;
}

/**
 * After the person's read marker moved: removes their row there once its
 * newest message is read. Their tabs hear of it when there was a row at all,
 * since what is left of it counts less. Never fails: a row with nothing unread
 * shows nothing anyway.
 */
export async function clearReadNotice(
  userId: string,
  conversation: Pick<OpenConversation, "id" | "kind">,
  rootId: string | null
): Promise<void> {
  const place = { conversationId: conversation.id, rootId };
  try {
    const marker = place.rootId
      ? sql`select last_read_id from ${chatThreadFollows}
          where root_id = ${place.rootId} and user_id = ${userId}`
      : sql`select last_read_id from ${chatReadPositions}
          where conversation_id = ${place.conversationId}
            and user_id = ${userId}`;
    const mine = and(eq(chatNotices.userId, userId), isPlace(place));
    const removed = await db
      .delete(chatNotices)
      .where(and(mine, sql`${chatNotices.messageId} <= (${marker})`))
      .returning({ id: chatNotices.id });
    if (removed.length > 0 || (await db.$count(chatNotices, mine)) > 0) {
      void publishBellChange([userId], bellChange(conversation.kind));
    }
  } catch (error) {
    logFailure("clearing", error);
  }
}

/** Who has a row at this place. Never fails: nobody is told then. */
export async function noticeHolders(place: Place): Promise<string[]> {
  try {
    const rows = await db
      .select({ userId: chatNotices.userId })
      .from(chatNotices)
      .where(isPlace(place));
    return rows.map((row) => row.userId);
  } catch (error) {
    logFailure("lookup", error);
    return [];
  }
}

/**
 * Removes one of the rows the person sees, or all, as "mark as read" in the
 * bell; the chat itself stays unread. With `messageId`, the newest the row was
 * shown with, it stays when another came since. An agent does it for them like
 * their own session, in channels only. Somebody acting as them gets "refused"
 * for a row they see, and for one they do not see what everybody gets for one
 * that does not exist: "none".
 */
export async function dismissChatNotices(
  scope: AccessScope,
  { id, messageId }: { id?: string; messageId?: string } = {}
): Promise<"done" | "refused" | "none"> {
  const { userId } = scope;
  const isActingAs = scope.isActingAs === true;
  if (isActingAs && !id) return "done";
  const seen = and(
    eq(chatNotices.userId, userId),
    id ? eq(chatNotices.id, id) : undefined,
    openConversationsFilter(scope)
  );
  const isThere = async () => {
    const rows = await db
      .select({ id: chatNotices.id })
      .from(chatNotices)
      .innerJoin(
        chatConversations,
        eq(chatConversations.id, chatNotices.conversationId)
      )
      .where(seen);
    return rows.length > 0;
  };
  if (isActingAs) return (await isThere()) ? "refused" : "none";
  const removed = await removeRows(
    and(seen, messageId ? isNewestShown(userId, messageId) : undefined)
  );
  if (removed.length > 0) {
    void publishBellChange([userId], bellChange(...removed));
    return "done";
  }
  // It may have stayed for what came since, or because somebody holds it.
  return !id || (await isThere()) ? "done" : "none";
}

/**
 * Nothing that concerns the viewer came at the row's place after this message.
 * The row can name a later one that was deleted since, or no longer mentions
 * them: then its messages tell. Not of a row that moved while the statement
 * runs: it is asked again, but of the message that moved it nothing is seen.
 */
function isNewestShown(viewerId: string, messageId: string) {
  const one = { one: sql`1` };
  const before = alias(chatNotices, "before");
  const later = unreadAtPlace(viewerId, 1);
  return or(
    lte(chatNotices.messageId, messageId),
    and(
      exists(
        db
          .select(one)
          .from(before)
          .where(
            and(
              eq(before.id, chatNotices.id),
              eq(before.messageId, chatNotices.messageId)
            )
          )
      ),
      notExists(db.select(one).from(later).where(gt(later.id, messageId)))
    )
  );
}

/**
 * Several rows at once, without waiting for one that somebody holds. Answers
 * the kind of conversation of each that went, null for one that is gone.
 */
async function removeRows(
  where: SQL | undefined
): Promise<(OpenConversation["kind"] | null)[]> {
  const kind = db
    .select({ kind: chatConversations.kind })
    .from(chatConversations)
    .where(eq(chatConversations.id, chatNotices.conversationId));
  const free = db
    .select({ id: chatNotices.id })
    .from(chatNotices)
    .innerJoin(
      chatConversations,
      eq(chatConversations.id, chatNotices.conversationId)
    )
    .leftJoin(chatReadPositions, positionOf(chatNotices.userId))
    .leftJoin(chatThreadFollows, followOf(chatNotices.userId))
    .where(where)
    .for("update", { of: chatNotices, skipLocked: true });
  const removed = await db
    .delete(chatNotices)
    .where(inArray(chatNotices.id, free))
    .returning({
      kind: sql<OpenConversation["kind"] | null>`(${kind})`,
    });
  return removed.map((row) => row.kind);
}

/**
 * The daily sweep: rows of accounts that are gone, and rows with nothing
 * unread left, which can show nothing any more. A mute or lost access does not
 * count: both can end, and what is unread then comes back. Answers how many
 * went.
 */
export async function sweepChatNotices(): Promise<number> {
  const one = { one: sql`1` };
  const removed = await removeRows(
    and(
      // One that moves while this runs is asked again by this alone: of the
      // message that moved it the statement knows nothing.
      sql`${chatNotices.updatedAt} < now() - interval '1 hour'`,
      or(
        notExists(
          db.select(one).from(users).where(eq(users.id, chatNotices.userId))
        ),
        notExists(
          db
            .select(one)
            .from(unreadAtPlace(chatNotices.userId, 1, { evenMuted: true }))
        )
      )
    )
  );
  return removed.length;
}
