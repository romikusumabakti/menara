import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  assistantConversations,
  assistantMessageRatings,
  assistantMessages,
  users,
} from "@/lib/db/schema";
import {
  decodeKeysetCursor,
  encodeCursor,
  type KeysetKey,
  keysetAfter,
  keysetOrderBy,
  keysetPosition,
} from "@/lib/keyset";
import type { ConversationOwner, MessageStatus } from "./conversation-store";

/**
 * A person's thumbs up or down on an answer, with an optional comment. A
 * rating outlives its answer: a retry or an edit only nulls its message, and
 * the chat's deletion removes it. The comment is private text, so it never
 * reaches a log. No authorization here; the service checks the caller.
 */

export type MessageRating = {
  rating: "up" | "down";
  comment: string | null;
};

export type RatedMessage = {
  conversation: ConversationOwner;
  temporary: boolean;
  role: "user" | "assistant";
  status: MessageStatus;
  errorCode: string | null;
};

/** The message a rating names, with what decides whether it can be rated. */
export async function findRatedMessage(
  messageId: string
): Promise<RatedMessage | null> {
  const [row] = await db
    .select({
      conversationId: assistantMessages.conversationId,
      userId: assistantConversations.userId,
      temporary: assistantConversations.temporary,
      role: assistantMessages.role,
      status: assistantMessages.status,
      errorCode: assistantMessages.errorCode,
    })
    .from(assistantMessages)
    .innerJoin(
      assistantConversations,
      eq(assistantConversations.id, assistantMessages.conversationId)
    )
    .where(eq(assistantMessages.id, messageId))
    .limit(1);
  if (!row) return null;
  const { conversationId, userId, ...message } = row;
  return { conversation: { id: conversationId, userId }, ...message };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The answer, locked until the transaction ends; null when it or its chat is
 * gone. The chat is locked first, the order of a retry, an edit and a delete
 * (conversation-store.ts), which would deadlock with the opposite one. Key
 * share is the weakest lock their FOR UPDATE conflicts with.
 */
async function lockAnswer(tx: Tx, messageId: string) {
  const [conversation] = await tx
    .select({ id: assistantConversations.id })
    .from(assistantConversations)
    .where(
      inArray(
        assistantConversations.id,
        tx
          .select({ id: assistantMessages.conversationId })
          .from(assistantMessages)
          .where(eq(assistantMessages.id, messageId))
      )
    )
    .for("key share");
  if (!conversation) return null;
  // Read under that lock: a replacement may have just deleted it.
  const [message] = await tx
    .select({
      conversationId: assistantMessages.conversationId,
      createdAt: assistantMessages.createdAt,
      finishedAt: assistantMessages.finishedAt,
      errorCode: assistantMessages.errorCode,
    })
    .from(assistantMessages)
    .where(eq(assistantMessages.id, messageId))
    .for("share");
  return message ?? null;
}

/**
 * Stores or replaces the person's rating of an answer, copying when it was
 * answered and how it ended, which outlive the message. False, with nothing
 * written, if the message is gone by now (replaced meanwhile).
 */
export async function setRating(
  input: MessageRating & { messageId: string; userId: string }
): Promise<boolean> {
  const { messageId, userId, rating, comment } = input;
  return db.transaction(async (tx) => {
    const message = await lockAnswer(tx, messageId);
    if (!message) return false;
    await tx
      .insert(assistantMessageRatings)
      .values({
        conversationId: message.conversationId,
        messageId,
        userId,
        rating,
        comment,
        answeredAt: message.finishedAt ?? message.createdAt,
        errorCode: message.errorCode,
      })
      .onConflictDoUpdate({
        target: [
          assistantMessageRatings.messageId,
          assistantMessageRatings.userId,
        ],
        set: { rating, comment, updatedAt: sql`now()` },
      })
      .catch((error: { cause?: { code?: string } }) => {
        // The query error carries its parameters, the comment among them,
        // and would be logged as it is.
        throw new Error(
          `could not store a rating (${error.cause?.code ?? "unknown"})`
        );
      });
    return true;
  });
}

/**
 * Removes the person's rating of an answer, if there is one. False if the
 * message is gone by now, whose rating then stays.
 */
export async function clearRating(
  messageId: string,
  userId: string
): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!(await lockAnswer(tx, messageId))) return false;
    await tx
      .delete(assistantMessageRatings)
      .where(
        and(
          eq(assistantMessageRatings.messageId, messageId),
          eq(assistantMessageRatings.userId, userId)
        )
      );
    return true;
  });
}

/** The person's ratings of these messages, by message id. */
export async function ratingsOfMessages(
  messageIds: string[],
  userId: string
): Promise<Map<string, MessageRating>> {
  if (messageIds.length === 0) return new Map();
  const rows = await db
    .select({
      messageId: assistantMessageRatings.messageId,
      rating: assistantMessageRatings.rating,
      comment: assistantMessageRatings.comment,
    })
    .from(assistantMessageRatings)
    .where(
      and(
        inArray(assistantMessageRatings.messageId, messageIds),
        eq(assistantMessageRatings.userId, userId)
      )
    );
  return new Map(
    rows.flatMap(({ messageId, rating, comment }) =>
      messageId ? [[messageId, { rating, comment }]] : []
    )
  );
}

/**
 * A rating as admins see it: nothing in it leads to the chat (no chat title,
 * conversation or message id, or message text).
 */
export type RatedAnswer = MessageRating & {
  /** The rating's own id. */
  id: string;
  answeredAt: string;
  errorCode: string | null;
  person: { id: string; name: string };
};

const RATINGS_MAX = 50;

/**
 * One page of everyone's ratings, newest first by when first given. Throws
 * InvalidCursorError for a cursor that does not decode.
 */
export async function listRatings(input: {
  rating?: MessageRating["rating"];
  cursor?: string;
  limit: number;
}): Promise<{ ratings: RatedAnswer[]; nextCursor: string | null }> {
  const keys: KeysetKey[] = [
    { expr: assistantMessageRatings.createdAt, cast: "timestamp" },
    { expr: assistantMessageRatings.id, cast: "uuid" },
  ];
  const conditions: SQL[] = [];
  if (input.rating) {
    conditions.push(eq(assistantMessageRatings.rating, input.rating));
  }
  if (input.cursor) {
    const after = decodeKeysetCursor(input.cursor, keys);
    conditions.push(keysetAfter(keys, "desc", after));
  }
  const limit = Math.min(input.limit, RATINGS_MAX);
  const rows = await db
    .select({
      id: assistantMessageRatings.id,
      rating: assistantMessageRatings.rating,
      comment: assistantMessageRatings.comment,
      answeredAt: assistantMessageRatings.answeredAt,
      errorCode: assistantMessageRatings.errorCode,
      userId: assistantMessageRatings.userId,
      userName: users.name,
      position: keysetPosition(keys),
    })
    .from(assistantMessageRatings)
    .innerJoin(users, eq(users.id, assistantMessageRatings.userId))
    .where(and(...conditions))
    .orderBy(...keysetOrderBy(keys, "desc"))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    ratings: page.map(
      ({ position: _position, userId, userName, answeredAt, ...row }) => ({
        ...row,
        answeredAt: answeredAt.toISOString(),
        person: { id: userId, name: userName },
      })
    ),
    nextCursor:
      rows.length > limit && last ? encodeCursor(last.position) : null,
  };
}
