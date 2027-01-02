import {
  and,
  asc,
  count,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  not,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import type { ChatFile } from "@/lib/chat/types";
import { type DbExecutor, type DbTransaction, db } from "@/lib/db";
import { one } from "@/lib/db/one";
import {
  type ChatFileRow,
  chatConversations,
  chatFileColumns,
  chatFiles,
  chatMembers,
  chatMessages,
  users,
} from "@/lib/db/schema";
import { pgErrorCode } from "@/lib/domains/errors";
import { deleteObject } from "@/lib/storage";
import { isObjectMissing } from "@/lib/storage-errors";

// The files of team chat. A row is the only record of its object, and the
// bucket is never listed: what has no row is left alone. So a row goes in two
// steps. First it is made dead in the database (no conversation): nobody can
// open or send it from then on. Then its object is deleted, then the row. What
// fails on the way is done by the next sweep. No call to the storage happens
// inside a transaction.

/** Where a file's object is. */
export const chatFileKey = (id: string) => `chat-files/${id}`;

export function toChatFile(row: ChatFileRow): ChatFile {
  const { id, name, contentType, size, width, height } = row;
  return { id, name, contentType, size, width, height };
}

/** The files of these messages, each in its order; one without is absent. */
export async function filesOn(
  messageIds: readonly string[]
): Promise<Map<string, ChatFile[]>> {
  if (messageIds.length === 0) return new Map();
  const rows = await db
    .select(chatFileColumns)
    .from(chatFiles)
    .where(inArray(chatFiles.messageId, [...messageIds]))
    .orderBy(asc(chatFiles.position));
  const byMessage = new Map<string, ChatFile[]>();
  for (const row of rows) {
    if (!row.messageId) continue;
    const files = byMessage.get(row.messageId) ?? [];
    byMessage.set(row.messageId, files);
    files.push(toChatFile(row));
  }
  return byMessage;
}

const isDead = isNull(chatFiles.conversationId);
const isUnsent = and(
  isNotNull(chatFiles.conversationId),
  isNull(chatFiles.messageId),
  isNull(chatFiles.position)
);
/** What makes a row dead. */
const DEAD = { conversationId: null, messageId: null };

/**
 * The unsent files of a person from the last hour. Older ones are mostly
 * what a closed tab or a sign-out left behind: nobody can send those any more,
 * and they must not stand in the way until the sweep takes them.
 */
export async function countUnsentFiles(
  uploaderId: string,
  executor: DbExecutor = db
): Promise<number> {
  const [row] = await executor
    .select({ n: count() })
    .from(chatFiles)
    .where(
      and(
        isUnsent,
        eq(chatFiles.uploaderId, uploaderId),
        sql`${chatFiles.createdAt} > now() - interval '1 hour'`
      )
    );
  return row?.n ?? 0;
}

/**
 * Stores the row of an upload, unless its uploader holds `max` unsent files
 * ("tooMany") or its conversation is gone by now ("gone"). Uploads of one
 * person count and insert one after the other.
 */
export async function insertFile(
  values: Omit<
    typeof chatFiles.$inferInsert,
    "id" | "messageId" | "position" | "createdAt"
  >,
  max: number
): Promise<ChatFileRow | "tooMany" | "gone"> {
  const { uploaderId } = values;
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`chat-files:${uploaderId}`}::text, 0))`
      );
      if ((await countUnsentFiles(uploaderId, tx)) >= max) return "tooMany";
      return one(
        await tx.insert(chatFiles).values(values).returning(chatFileColumns),
        "chat file"
      );
    });
  } catch (error) {
    if (pgErrorCode(error) === "23503") return "gone";
    throw error;
  }
}

/** Whether the file can still be sent: neither discarded nor deleted. */
export async function isStillUnsent(id: string): Promise<boolean> {
  const rows = await db
    .select({ id: chatFiles.id })
    .from(chatFiles)
    .where(and(isUnsent, eq(chatFiles.id, id)));
  return rows.length > 0;
}

/**
 * Inside a send: locks these files and tells whether each is an unsent one of
 * the author in this conversation. What discards one waits for the send, and
 * the other way round.
 */
export async function lockUnsentFiles(
  tx: DbTransaction,
  ids: readonly string[],
  { conversationId, authorId }: { conversationId: string; authorId: string }
): Promise<boolean> {
  if (ids.length === 0) return true;
  const rows = await tx
    .select({ id: chatFiles.id })
    .from(chatFiles)
    .where(
      and(
        inArray(chatFiles.id, [...ids]),
        isUnsent,
        eq(chatFiles.conversationId, conversationId),
        eq(chatFiles.uploaderId, authorId)
      )
    )
    .orderBy(chatFiles.id)
    .for("update");
  return rows.length === ids.length;
}

/** Gives the message its files, which lockUnsentFiles has locked. */
export async function attachFiles(
  tx: DbTransaction,
  messageId: string,
  ids: readonly string[]
): Promise<void> {
  for (const [position, id] of ids.entries()) {
    await tx
      .update(chatFiles)
      .set({ messageId, position })
      .where(eq(chatFiles.id, id));
  }
}

/**
 * Inside the deletion of these messages: makes their files dead. Their ids,
 * for clearFiles after the commit.
 */
export async function detachFiles(
  tx: DbTransaction,
  messageIds: readonly string[]
): Promise<string[]> {
  const rows = await tx
    .update(chatFiles)
    .set(DEAD)
    .where(inArray(chatFiles.messageId, [...messageIds]))
    .returning({ id: chatFiles.id });
  return rows.map((row) => row.id);
}

/** Makes an unsent file dead; false when it is none any more. */
export async function discardFile(id: string): Promise<boolean> {
  const rows = await db
    .update(chatFiles)
    .set(DEAD)
    .where(and(isUnsent, eq(chatFiles.id, id)))
    .returning({ id: chatFiles.id });
  return rows.length > 0;
}

const CLEARED_AT_ONCE = 5;

/**
 * Deletes the objects of these dead files, each followed by its row. Never
 * rejects: a file whose object cannot be deleted keeps its row for the next
 * sweep. Answers how many went.
 */
export async function clearFiles(ids: readonly string[]): Promise<number> {
  let cleared = 0;
  const waiting = [...ids];
  const work = async () => {
    for (let id = waiting.shift(); id; id = waiting.shift()) {
      try {
        await deleteObject(chatFileKey(id)).catch((error) => {
          if (!isObjectMissing(error)) throw error;
        });
        await db.delete(chatFiles).where(and(eq(chatFiles.id, id), isDead));
        cleared += 1;
      } catch (error) {
        console.error(
          `[chat] could not delete file ${id}:`,
          error instanceof Error ? error.name : "unknown error"
        );
      }
    }
  };
  await Promise.all(Array.from({ length: CLEARED_AT_ONCE }, work));
  return cleared;
}

const SWEEP_PAGE = 200;

/**
 * The daily sweep (job `chat/files.sweep`). Direct conversations whose members
 * all had their account deleted go: nobody can open them again. Files nobody
 * can open any more, and those not sent within a day, are made dead, and every
 * dead file is cleared. An unsent file of a deleted account does not wait for
 * its day. Answers how many files went.
 */
export async function sweepChatFiles(): Promise<number> {
  // Rows somebody else holds are left for the next day (skip locked): a sweep
  // that waits for nobody cannot deadlock with a send or an account's delete.
  const deserted = db
    .select({ id: chatConversations.id })
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.kind, "direct"),
        // Members are stored with their conversation and never added, so one
        // without any stays without.
        notExists(
          db
            .select({ one: sql`1` })
            .from(chatMembers)
            .where(eq(chatMembers.conversationId, chatConversations.id))
        )
      )
    )
    .for("update", { skipLocked: true });
  await db
    .delete(chatConversations)
    .where(inArray(chatConversations.id, deserted));

  const ended = db
    .select({ id: chatFiles.id })
    .from(chatFiles)
    .leftJoin(chatMessages, eq(chatMessages.id, chatFiles.messageId))
    .where(
      and(
        not(isDead),
        or(
          and(
            isUnsent,
            or(
              sql`${chatFiles.createdAt} < now() - interval '1 day'`,
              notExists(
                db
                  .select({ one: sql`1` })
                  .from(users)
                  .where(eq(users.id, chatFiles.uploaderId))
              )
            )
          ),
          // An older version deleted the message: its row is gone, or it
          // stays for its replies with the file still on it.
          and(isNull(chatFiles.messageId), isNotNull(chatFiles.position)),
          isNotNull(chatMessages.deletedAt)
        )
      )
    )
    .for("update", { of: chatFiles, skipLocked: true });
  await db.update(chatFiles).set(DEAD).where(inArray(chatFiles.id, ended));

  let cleared = 0;
  let after: string | undefined;
  for (;;) {
    const page = await db
      .select({ id: chatFiles.id })
      .from(chatFiles)
      .where(and(isDead, after ? gt(chatFiles.id, after) : undefined))
      .orderBy(asc(chatFiles.id))
      .limit(SWEEP_PAGE);
    cleared += await clearFiles(page.map((row) => row.id));
    after = page.at(-1)?.id;
    if (!after) break;
  }
  if (cleared > 0) console.info(`[chat] removed ${cleared} files`);
  return cleared;
}
