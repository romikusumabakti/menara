import {
  and,
  asc,
  desc,
  eq,
  getColumns,
  inArray,
  type SQL,
  sql,
} from "drizzle-orm";
import { db } from "@/lib/db";
import {
  assistantConversations,
  assistantMessages,
  assistantShareFiles,
  assistantShareRecipients,
  assistantShares,
  users,
} from "@/lib/db/schema";
import type { ShareContent, ShareRequirements } from "./share-types";

/**
 * The Postgres side of shared chats: a frozen copy of a chat, the people it
 * is shared with and its own copies of the files. No authorization here; the
 * service checks the caller first. Storage keys are returned for the caller
 * to remove after the commit.
 *
 * Locks are taken on the conversation first, then the share, so a copy, a
 * leave and a deletion at once wait for each other.
 */

export type ShareFileRow = {
  id: string;
  /** The message of the copy; it may be gone from the chat. */
  messageId: string;
  filename: string;
  mediaType: string;
  size: number;
  storageKey: string;
};

export type ShareRow = {
  id: string;
  conversationId: string;
  ownerId: string;
  title: string;
  content: ShareContent;
  requirements: ShareRequirements;
  copiedAt: Date;
  createdAt: Date;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The share of a chat; null when it is not shared. */
export async function findShareOfConversation(
  conversationId: string
): Promise<ShareRow | null> {
  const [row] = await db
    .select()
    .from(assistantShares)
    .where(eq(assistantShares.conversationId, conversationId))
    .limit(1);
  return row ?? null;
}

export async function findShare(shareId: string): Promise<ShareRow | null> {
  const [row] = await db
    .select()
    .from(assistantShares)
    .where(eq(assistantShares.id, shareId))
    .limit(1);
  return row ?? null;
}

export async function filesOfShare(shareId: string): Promise<ShareFileRow[]> {
  const { shareId: _, ...columns } = getColumns(assistantShareFiles);
  return db
    .select(columns)
    .from(assistantShareFiles)
    .where(eq(assistantShareFiles.shareId, shareId))
    .orderBy(asc(assistantShareFiles.id));
}

/** A share with its files, both read at one moment. */
export type ShareCopy = ShareRow & { files: ShareFileRow[] };

/**
 * findShare with its files, in one snapshot: an update of the copy meanwhile
 * gives either all of the old one or all of the new.
 */
export async function findShareCopy(
  shareId: string
): Promise<ShareCopy | null> {
  const { shareId: _, ...fileColumns } = getColumns(assistantShareFiles);
  return db.transaction(
    async (tx) => {
      const [share] = await tx
        .select()
        .from(assistantShares)
        .where(eq(assistantShares.id, shareId))
        .limit(1);
      if (!share) return null;
      const files = await tx
        .select(fileColumns)
        .from(assistantShareFiles)
        .where(eq(assistantShareFiles.shareId, shareId))
        .orderBy(asc(assistantShareFiles.id));
      return { ...share, files };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" }
  );
}

/** One file of a share, with the share it belongs to. */
export async function findShareFile(
  fileId: string
): Promise<(ShareFileRow & { shareId: string }) | null> {
  const [row] = await db
    .select()
    .from(assistantShareFiles)
    .where(eq(assistantShareFiles.id, fileId))
    .limit(1);
  return row ?? null;
}

/** How a person is shown where a chat is shared. */
export type ShareUser = {
  id: string;
  name: string;
  preferredName: string | null;
  email: string;
  image: string | null;
};

/** The users with these ids, or all of them, by name. */
export async function shareUsers(ids?: string[]): Promise<ShareUser[]> {
  return db
    .select({
      id: users.id,
      name: users.name,
      preferredName: users.preferredName,
      email: users.email,
      image: users.image,
    })
    .from(users)
    .where(ids && inArray(users.id, ids))
    .orderBy(asc(users.name), asc(users.id));
}

/** The user ids a share is for. */
export async function recipientsOfShare(shareId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: assistantShareRecipients.userId })
    .from(assistantShareRecipients)
    .where(eq(assistantShareRecipients.shareId, shareId))
    .orderBy(
      asc(assistantShareRecipients.createdAt),
      asc(assistantShareRecipients.userId)
    );
  return rows.map((r) => r.userId);
}

/** What the user received, the newest shared with them first. */
export async function sharesWithRecipient(
  userId: string
): Promise<(Omit<ShareRow, "content"> & { sharedAt: Date })[]> {
  const { content: _, ...columns } = getColumns(assistantShares);
  return db
    .select({ ...columns, sharedAt: assistantShareRecipients.createdAt })
    .from(assistantShareRecipients)
    .innerJoin(
      assistantShares,
      eq(assistantShares.id, assistantShareRecipients.shareId)
    )
    .where(eq(assistantShareRecipients.userId, userId))
    .orderBy(
      desc(assistantShareRecipients.createdAt),
      desc(assistantShares.id)
    );
}

/**
 * Shares a chat with `userIds`, or adds them to its share. "existing": the
 * share keeps its copy, so `files` were not stored and the caller removes
 * their objects. "gone" (nothing written) when the owner's chat was deleted
 * meanwhile; "changed" (nothing written) when it has other messages than
 * `messageIds`, those it had when it was read. `added` are the people who
 * were not on it yet.
 */
export async function saveShare(values: {
  conversationId: string;
  ownerId: string;
  title: string;
  content: ShareContent;
  requirements: ShareRequirements;
  files: ShareFileRow[];
  userIds: string[];
  messageIds: string[];
}): Promise<
  | { status: "created" | "existing"; shareId: string; added: string[] }
  | { status: "gone" }
  | { status: "changed" }
> {
  const { files, userIds, messageIds, ...copy } = values;
  return db.transaction(async (tx) => {
    const [conversation] = await tx
      .select({ id: assistantConversations.id })
      .from(assistantConversations)
      .where(
        and(
          eq(assistantConversations.id, copy.conversationId),
          eq(assistantConversations.userId, copy.ownerId)
        )
      )
      .for("update");
    if (!conversation) return { status: "gone" };
    if (!(await hasMessages(tx, copy.conversationId, messageIds))) {
      return { status: "changed" };
    }

    // Locked, so its last person leaving now cannot take it away.
    const [existing] = await tx
      .select({ id: assistantShares.id })
      .from(assistantShares)
      .where(eq(assistantShares.conversationId, copy.conversationId))
      .for("update");
    let shareId = existing?.id;
    if (!shareId) {
      const [created] = await tx
        .insert(assistantShares)
        .values(copy)
        .returning({ id: assistantShares.id });
      if (!created) throw new Error("share insert returned no row");
      shareId = created.id;
      await insertFiles(tx, shareId, files);
    }
    return {
      status: existing ? "existing" : "created",
      shareId,
      added: await addRecipients(tx, shareId, userIds),
    };
  });
}

/** Whether a chat, locked by the caller, has exactly these messages. */
async function hasMessages(
  tx: Tx,
  conversationId: string,
  messageIds: string[]
): Promise<boolean> {
  const now = await tx
    .select({ id: assistantMessages.id })
    .from(assistantMessages)
    .where(eq(assistantMessages.conversationId, conversationId))
    .orderBy(asc(assistantMessages.id));
  return (
    now.length === messageIds.length &&
    now.every((m, i) => m.id === messageIds[i])
  );
}

/** How long keysWithoutShare waits for a transaction on the chat to end. */
const UNCLEAR_COMMIT_WAIT = "5s";

/**
 * Those of the storage keys that no share holds. For after a save that threw,
 * which may still have been committed: the chat is locked, as a save does, so
 * one still running on the server ends first. Throws when it does not.
 */
export async function keysWithoutShare(
  conversationId: string,
  storageKeys: string[]
): Promise<string[]> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('lock_timeout', ${UNCLEAR_COMMIT_WAIT}, true)`
    );
    await tx
      .select({ id: assistantConversations.id })
      .from(assistantConversations)
      .where(eq(assistantConversations.id, conversationId))
      .for("update");
    const held = await tx
      .select({ storageKey: assistantShareFiles.storageKey })
      .from(assistantShareFiles)
      .where(inArray(assistantShareFiles.storageKey, storageKeys));
    const keys = new Set(held.map((f) => f.storageKey));
    return storageKeys.filter((key) => !keys.has(key));
  });
}

/**
 * Adds people to a share, whose copy stays. The ones who were not on it yet,
 * or null (nothing written) when the share is gone.
 */
export async function addShareRecipients(
  shareId: string,
  userIds: string[]
): Promise<string[] | null> {
  return db.transaction(async (tx) => {
    // Locked, so its last person leaving now cannot take it away.
    const [share] = await tx
      .select({ id: assistantShares.id })
      .from(assistantShares)
      .where(eq(assistantShares.id, shareId))
      .for("update");
    return share ? addRecipients(tx, shareId, userIds) : null;
  });
}

async function insertFiles(
  tx: Tx,
  shareId: string,
  files: ShareFileRow[]
): Promise<void> {
  if (files.length === 0) return;
  await tx
    .insert(assistantShareFiles)
    .values(files.map((file) => ({ ...file, shareId })));
}

/** The ones who were not on the share yet. */
async function addRecipients(
  tx: Tx,
  shareId: string,
  userIds: string[]
): Promise<string[]> {
  if (userIds.length === 0) return [];
  const added = await tx
    .insert(assistantShareRecipients)
    .values(userIds.map((userId) => ({ shareId, userId })))
    .onConflictDoNothing()
    .returning({ userId: assistantShareRecipients.userId });
  return added.map((r) => r.userId);
}

/**
 * Replaces the copy and its files; the people stay. The old files' storage
 * keys, or null (nothing written) when the share is gone, or "changed"
 * (nothing written) when the chat has other messages than `messageIds`,
 * those it had when it was read.
 */
export async function replaceShareCopy(
  shareId: string,
  values: Pick<ShareRow, "title" | "content" | "requirements"> & {
    files: ShareFileRow[];
    messageIds: string[];
  }
): Promise<{ removedKeys: string[] } | "changed" | null> {
  const { files, messageIds, ...copy } = values;
  return db.transaction(async (tx) => {
    // The chat first, as every lock here.
    const [chat] = await tx
      .select({ id: assistantConversations.id })
      .from(assistantConversations)
      .where(
        inArray(
          assistantConversations.id,
          tx
            .select({ id: assistantShares.conversationId })
            .from(assistantShares)
            .where(eq(assistantShares.id, shareId))
        )
      )
      .for("update");
    if (!chat) return null;
    if (!(await hasMessages(tx, chat.id, messageIds))) return "changed";
    const [share] = await tx
      .update(assistantShares)
      .set({ ...copy, copiedAt: sql`now()` })
      .where(eq(assistantShares.id, shareId))
      .returning({ id: assistantShares.id });
    if (!share) return null;
    const removedKeys = await deleteFiles(tx, shareId);
    await insertFiles(tx, shareId, files);
    return { removedKeys };
  });
}

/**
 * Takes a person off the share, and deletes it when nobody is left
 * (`stopped`). The share is locked, so the last two leaving at once cannot
 * both see the other still on it.
 */
export async function removeRecipient(
  shareId: string,
  userId: string
): Promise<{ removed: boolean; stopped: boolean; removedKeys: string[] }> {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: assistantShares.id })
      .from(assistantShares)
      .where(eq(assistantShares.id, shareId))
      .for("update");
    const removed = await tx
      .delete(assistantShareRecipients)
      .where(
        and(
          eq(assistantShareRecipients.shareId, shareId),
          eq(assistantShareRecipients.userId, userId)
        )
      )
      .returning({ userId: assistantShareRecipients.userId });
    if (removed.length === 0) {
      return { removed: false, stopped: false, removedKeys: [] };
    }
    const [left] = await tx
      .select({ userId: assistantShareRecipients.userId })
      .from(assistantShareRecipients)
      .where(eq(assistantShareRecipients.shareId, shareId))
      .limit(1);
    if (left) return { removed: true, stopped: false, removedKeys: [] };
    const removedKeys = await deleteShareRow(
      tx,
      eq(assistantShares.id, shareId)
    );
    return { removed: true, stopped: true, removedKeys: removedKeys ?? [] };
  });
}

/**
 * Deletes the share, its people and files; the files' storage keys, or null
 * when there was no share to delete.
 */
export async function deleteShare(shareId: string): Promise<string[] | null> {
  return db.transaction((tx) =>
    deleteShareRow(tx, eq(assistantShares.id, shareId))
  );
}

/** deleteShare for a chat's share, within the chat's own deletion. */
export async function deleteShareOfConversation(
  tx: Tx,
  conversationId: string
): Promise<string[]> {
  const where = eq(assistantShares.conversationId, conversationId);
  return (await deleteShareRow(tx, where)) ?? [];
}

/**
 * The share is locked before its files are read, so an update of the copy
 * that is still running cannot leave files nobody collects.
 */
async function deleteShareRow(tx: Tx, where: SQL): Promise<string[] | null> {
  const [share] = await tx
    .select({ id: assistantShares.id })
    .from(assistantShares)
    .where(where)
    .for("update");
  if (!share) return null;
  const storageKeys = await deleteFiles(tx, share.id);
  await tx.delete(assistantShares).where(eq(assistantShares.id, share.id));
  return storageKeys;
}

async function deleteFiles(tx: Tx, shareId: string): Promise<string[]> {
  const files = await tx
    .delete(assistantShareFiles)
    .where(eq(assistantShareFiles.shareId, shareId))
    .returning({ storageKey: assistantShareFiles.storageKey });
  return files.map((f) => f.storageKey);
}
