import { z } from "zod";
import {
  type AccessScope,
  accessScopeFromSession,
  accessScopesOfActiveUsers,
} from "@/lib/access-scope";
import { recordActivity } from "@/lib/activity";
import {
  loadConversationDetail,
  type StoredConversationDetail,
} from "@/lib/assistant/conversation-store";
import type { AssistantErrorCodeKey } from "@/lib/assistant/errors";
import {
  type UploadSummary,
  uploadsOfConversation,
} from "@/lib/assistant/file-store";
import {
  loadShareTargets,
  openableShares,
  openShare,
  type ShareBlocker,
  shareBlocker,
  targetsSeenBy,
} from "@/lib/assistant/share-access";
import { copyMessages } from "@/lib/assistant/share-content";
import { requirementsOf } from "@/lib/assistant/share-requirements";
import {
  addShareRecipients,
  deleteShare,
  filesOfShare,
  findShare,
  findShareFile,
  findShareOfConversation,
  keysWithoutShare,
  recipientsOfShare,
  removeRecipient,
  replaceShareCopy,
  type ShareFileRow,
  type ShareRow,
  type ShareUser,
  saveShare,
  sharesWithRecipient,
  shareUsers,
} from "@/lib/assistant/share-store";
import type {
  ShareContent,
  SharedMessage,
  ShareRequirements,
} from "@/lib/assistant/share-types";
import type { MessageSubject } from "@/lib/assistant/subject";
import { describeSubjects } from "@/lib/assistant/subject-resolver";
import { pgErrorCode } from "@/lib/domains/errors";
import { createNotification } from "@/lib/notifications";
import { copyObject, deleteStoredObjects } from "@/lib/storage";
import { isObjectMissing } from "@/lib/storage-errors";
import { uuidSchema } from "@/lib/validation";
import { notFound } from "@/server/errors";
import {
  ownConversation,
  refusal,
  requireAssistantGate,
} from "@/server/services/assistant";
import { fileDownload } from "@/server/services/assistant-files";

/**
 * Sharing a chat: a frozen copy of it, with its own copies of the files, for
 * chosen people. Every function passes the Assistant's gate; the owner's go
 * through ownConversation, a reader's through openShare, which checks at
 * every open that the person still meets what the copy needs
 * (lib/assistant/share-access.ts). A share left without people, because their
 * accounts were deleted, counts as not shared.
 *
 * What a reader gets is built field by field: rows are never passed on.
 */

const MAX_PEOPLE_PER_REQUEST = 50;

export const shareConversationInputSchema = z.object({
  conversationId: uuidSchema,
  userIds: z.array(uuidSchema).min(1).max(MAX_PEOPLE_PER_REQUEST),
});

export const removeShareRecipientInputSchema = z.object({
  conversationId: uuidSchema,
  userId: uuidSchema,
});

// Not checked to be an id here: a malformed one gets the 404 of any other
// share that is not the caller's.
export const shareIdInputSchema = z.object({ shareId: z.string() });

/** Why a chat cannot be copied now. */
type ShareRefusal = Extract<
  AssistantErrorCodeKey,
  | "assistant.temporary_chat"
  | "assistant.nothing_to_share"
  | "assistant.busy"
  | "assistant.share_restricted"
>;

export type SharePerson = ShareUser & {
  /** The chat is shared with them. */
  added: boolean;
  /** Why they cannot open it; null when they can. */
  blocker: ShareBlocker | null;
};

type ShareStateFile = Omit<UploadSummary, "id">;

export type ShareState = {
  /** `outdated`: the chat has other messages or another title by now. */
  share: { id: string; copiedAt: string; outdated: boolean } | null;
  /** Why it cannot be shared (or updated) now; null when it can. */
  refusal: ShareRefusal | null;
  mayMentionOthers: boolean;
  /** Of the copy, or of the chat when it is not shared. */
  files: ShareStateFile[];
  /**
   * What an update would put in the copy; null unless the copy is outdated
   * and may be updated now.
   */
  next: { files: ShareStateFile[]; mayMentionOthers: boolean } | null;
  /**
   * The active users but the owner, and the deactivated ones who have it;
   * judged by what the copy needs, or the chat when it is not shared. None
   * when the chat is restricted.
   */
  people: SharePerson[];
};

/** A shared chat's message as its reader gets it. */
export type SharedChatMessage = Omit<SharedMessage, "subject"> & {
  subject: MessageSubject | null;
  /** By the ids of the shared files (GET /shared-files/:id). */
  files: UploadSummary[];
};

export type SharedChat = {
  id: string;
  title: string;
  /** The display name of who shared it. */
  owner: string;
  copiedAt: string;
  messages: SharedChatMessage[];
};

export type SharedChatItem = {
  id: string;
  title: string;
  owner: string;
  sharedAt: string;
};

/** The chat's share; null when it is not shared, or with nobody any more. */
async function sharedCopyOf(conversationId: string): Promise<{
  share: ShareRow;
  people: string[];
} | null> {
  const share = await findShareOfConversation(conversationId);
  if (!share) return null;
  const people = await recipientsOfShare(share.id);
  return people.length > 0 ? { share, people } : null;
}

const PENDING: ReadonlySet<string> = new Set([
  "queued",
  "streaming",
  "awaiting_approval",
]);

type Draft = {
  refusal: ShareRefusal | null;
  content: ShareContent;
  /** Null when the chat holds something that cannot be shared. */
  requirements: ShareRequirements | null;
};

/** The copy the loaded chat would give, and what reading that copy takes. */
async function draftCopy(
  owner: AccessScope,
  detail: StoredConversationDetail
): Promise<Draft> {
  const needed = await requirementsOf(owner, detail);
  const refusalOf = (): ShareRefusal | null => {
    if (detail.temporary) return "assistant.temporary_chat";
    if (detail.messages.length === 0) return "assistant.nothing_to_share";
    if (detail.messages.some((m) => PENDING.has(m.status))) {
      return "assistant.busy";
    }
    return needed.ok ? null : "assistant.share_restricted";
  };
  return {
    refusal: refusalOf(),
    content: copyMessages(detail.messages),
    requirements: needed.ok ? needed.requirements : null,
  };
}

/** draftCopy of the owner's chat as it is now; refused when it cannot be. */
async function requireCopy(conversationId: string) {
  const detail = await loadConversationDetail(conversationId);
  if (!detail) notFound();
  const draft = await draftCopy(await accessScopeFromSession(), detail);
  if (draft.refusal) throw await refusal(409, draft.refusal);
  const { content, requirements } = draft;
  if (!requirements) throw await refusal(409, "assistant.share_restricted");
  return {
    detail,
    copy: {
      title: detail.title,
      content,
      requirements,
      // Compared when it is stored: the chat may move on while files are
      // copied, or have done so between the reads that loaded it.
      messageIds: detail.messages.map((m) => m.id),
    },
  };
}

/** The files on the messages that are in the copy. */
function filesInCopy(detail: StoredConversationDetail, content: ShareContent) {
  const copied = new Set(content.messages.map((m) => m.id));
  return detail.messages.flatMap((message) =>
    copied.has(message.id)
      ? message.files.map((file) => ({ ...file, messageId: message.id }))
      : []
  );
}

/**
 * Copies the files of the copy to their own objects. One whose object (or
 * row, by a retry meanwhile) is gone is left out. When any other cannot be
 * copied, none stays and the request is refused.
 */
async function copyFiles(
  detail: StoredConversationDetail,
  content: ShareContent,
  ownerId: string
): Promise<ShareFileRow[]> {
  const files = filesInCopy(detail, content);
  if (files.length === 0) return [];
  const stored = await uploadsOfConversation(detail.id, ownerId);
  const sources = new Map(
    [...stored.values()].flat().map((f) => [f.id, f.storageKey])
  );
  const targets = files.flatMap(({ id: sourceId, ...file }) => {
    const from = sources.get(sourceId);
    if (!from) return [];
    const id = Bun.randomUUIDv7();
    const row: ShareFileRow = {
      id,
      messageId: file.messageId,
      filename: file.filename,
      mediaType: file.mediaType,
      size: file.size,
      storageKey: `assistant-shares/${id}`,
    };
    return [{ from, row }];
  });
  const results = await Promise.allSettled(
    targets.map(({ from, row }) => copyObject(from, row.storageKey))
  );
  const failed = results.find(
    (r) => r.status === "rejected" && !isObjectMissing(r.reason)
  );
  if (failed?.status === "rejected") {
    console.error("[assistant] could not copy a shared file:", failed.reason);
    // All of them: a copy that reported a failure may still have been made.
    await deleteStoredObjects(targets.map(({ row }) => row.storageKey));
    throw await refusal(502, "assistant.unavailable");
  }
  return targets.flatMap(({ row }, i) =>
    results[i]?.status === "fulfilled" ? [row] : []
  );
}

/**
 * `store` with the copied files. When it throws, their objects are removed
 * again, but not those a share holds: the answer to a commit can get lost. A
 * person's account deleted meanwhile is a refusal.
 */
async function storingFiles<T>(
  conversationId: string,
  files: ShareFileRow[],
  store: () => Promise<T>
): Promise<T> {
  try {
    return await store();
  } catch (error) {
    await removeUnheldFiles(conversationId, files);
    throw await asRefusal(error);
  }
}

async function removeUnheldFiles(
  conversationId: string,
  files: ShareFileRow[]
): Promise<void> {
  if (files.length === 0) return;
  const keys = files.map((f) => f.storageKey);
  let unheld: string[];
  try {
    unheld = await keysWithoutShare(conversationId, keys);
  } catch (error) {
    console.error(
      `[assistant] could not check copied files, left in storage: ${keys.join(", ")}`,
      error
    );
    return;
  }
  await deleteStoredObjects(unheld);
}

const removeFiles = (files: ShareFileRow[]) =>
  deleteStoredObjects(files.map((f) => f.storageKey));

/** The foreign key error of a deleted account as the refusal it stands for. */
async function asRefusal(error: unknown): Promise<unknown> {
  return pgErrorCode(error) === "23503"
    ? refusal(409, "assistant.share_not_allowed")
    : error;
}

/** Whether each of the people may open a copy that needs `requirements`. */
async function mayAllOpen(
  userIds: string[],
  ownerId: string,
  requirements: ShareRequirements
): Promise<boolean> {
  const [scopes, targets] = await Promise.all([
    accessScopesOfActiveUsers(),
    loadShareTargets(requirements),
  ]);
  return userIds.every((userId) => {
    const scope = scopes.get(userId);
    return (
      userId !== ownerId &&
      scope !== undefined &&
      shareBlocker(scope, requirements, targets) === null
    );
  });
}

async function requireAllMayOpen(
  ...args: Parameters<typeof mayAllOpen>
): Promise<void> {
  if (!(await mayAllOpen(...args))) {
    throw await refusal(409, "assistant.share_not_allowed");
  }
}

/** The chat's share, whether it can be shared now, and with whom. */
export async function getShare(conversationId: string): Promise<ShareState> {
  const { conversation } = await ownConversation(conversationId);
  const [detail, shared] = await Promise.all([
    loadConversationDetail(conversation.id),
    sharedCopyOf(conversation.id),
  ]);
  if (!detail) notFound();
  const owner = await accessScopeFromSession();
  const draft = await draftCopy(owner, detail);
  const share = shared?.share;
  const requirements = share?.requirements ?? draft.requirements;
  const files = filesInCopy(detail, draft.content).map(stateFile);
  const outdated = share
    ? share.title !== detail.title || !sameMessages(share.content, detail)
    : false;
  return {
    share: share
      ? {
          id: share.id,
          copiedAt: share.copiedAt.toISOString(),
          outdated,
        }
      : null,
    refusal: draft.refusal,
    mayMentionOthers: requirements?.mayMentionOthers ?? false,
    files: share ? (await filesOfShare(share.id)).map(stateFile) : files,
    next:
      outdated && !draft.refusal && draft.requirements
        ? { files, mayMentionOthers: draft.requirements.mayMentionOthers }
        : null,
    people: requirements
      ? await candidates(owner, requirements, shared?.people ?? [])
      : [],
  };
}

const stateFile = ({ filename, mediaType, size }: ShareStateFile) => ({
  filename,
  mediaType,
  size,
});

function sameMessages(
  { messages }: ShareContent,
  detail: StoredConversationDetail
): boolean {
  return (
    messages.length === detail.messages.length &&
    messages.every((m, i) => m.id === detail.messages[i]?.id)
  );
}

async function candidates(
  owner: AccessScope,
  requirements: ShareRequirements,
  added: string[]
): Promise<SharePerson[]> {
  const [users, scopes, found] = await Promise.all([
    shareUsers(),
    accessScopesOfActiveUsers(),
    loadShareTargets(requirements),
  ]);
  const targets = targetsSeenBy(owner, found);
  return users.flatMap((user) => {
    if (user.id === owner.userId) return [];
    const scope = scopes.get(user.id);
    const hasIt = added.includes(user.id);
    // Kept while deactivated: the share opens again for them on reactivation.
    if (!scope && !hasIt) return [];
    const blocker: ShareBlocker | null = scope
      ? shareBlocker(scope, requirements, targets)
      : { reason: "inactive" };
    return [{ ...user, added: hasIt, blocker }];
  });
}

/**
 * Shares the caller's chat with people who may open it. The first ones make
 * the copy; later ones are only added to it, and it is never refreshed.
 */
export async function shareConversation(
  input: z.infer<typeof shareConversationInputSchema>
): Promise<{ shareId: string }> {
  const { conversation, userId: ownerId } = await ownConversation(
    input.conversationId
  );
  const userIds = [...new Set(input.userIds)];
  const share = await findShareOfConversation(conversation.id);
  const people = share ? await recipientsOfShare(share.id) : [];
  if (share && people.length > 0) {
    await requireAllMayOpen(userIds, ownerId, share.requirements);
    const added = await addShareRecipients(share.id, userIds).catch(
      async (error) => {
        throw await asRefusal(error);
      }
    );
    if (added) {
      await announce(share, added);
      return { shareId: share.id };
    }
    // Stopped meanwhile: shared anew below.
  }

  const { detail, copy } = await requireCopy(conversation.id);
  await requireAllMayOpen(userIds, ownerId, copy.requirements);
  // Nobody has it any more: its next people never get the old copy. By its
  // id, as another tab may have shared the chat since.
  if (share && people.length === 0) await endShare(share.id);
  const files = await copyFiles(detail, copy.content, ownerId);
  const saved = await storingFiles(conversation.id, files, () =>
    saveShare({
      ...copy,
      conversationId: conversation.id,
      ownerId,
      files,
      userIds,
    })
  );
  if (saved.status === "gone") {
    await removeFiles(files);
    notFound();
  }
  if (saved.status === "changed") {
    await removeFiles(files);
    throw await refusal(409, "assistant.busy");
  }
  const { shareId, added } = saved;
  if (saved.status === "created") {
    await announce({ id: shareId, ownerId, title: copy.title }, added);
    return { shareId };
  }

  // Another tab was first, so theirs is the copy these people were added to.
  await removeFiles(files);
  const theirs = await findShare(shareId);
  if (!theirs) notFound();
  if (!(await mayAllOpen(added, ownerId, theirs.requirements))) {
    for (const userId of added) await takeOff(shareId, userId);
    throw await refusal(409, "assistant.share_not_allowed");
  }
  await announce(theirs, added);
  return { shareId };
}

/** Deletes a share with its files; false when it was gone already. */
async function endShare(shareId: string): Promise<boolean> {
  const storageKeys = await deleteShare(shareId);
  if (!storageKeys) return false;
  await deleteStoredObjects(storageKeys);
  return true;
}

/** removeRecipient, with the files of a share that ends by it. */
async function takeOff(shareId: string, userId: string) {
  const { removed, stopped, removedKeys } = await removeRecipient(
    shareId,
    userId
  );
  await deleteStoredObjects(removedKeys);
  return { removed, stopped };
}

/** Tells the people just added, and the activity log. */
async function announce(
  share: Pick<ShareRow, "id" | "ownerId" | "title">,
  added: string[]
): Promise<void> {
  if (added.length === 0) return;
  const users = await shareUsers([share.ownerId, ...added]);
  const actor = users.find((u) => u.id === share.ownerId)?.name ?? "";
  await logShare(share.ownerId, "assistant.chat_shared", share.id, {
    users: users
      .filter((u) => u.id !== share.ownerId)
      .map((u) => u.name)
      .join(", "),
  });
  await Promise.all(
    added.map((userId) =>
      createNotification({
        userId,
        type: "chat_shared",
        data: { actor, title: share.title },
        href: `/assistant/shared/${share.id}`,
        audience: { shareId: share.id },
      })
    )
  );
}

/** Who shared, and with whom; never the chat's title. */
function logShare(
  actorId: string,
  action:
    | "assistant.chat_shared"
    | "assistant.share_updated"
    | "assistant.share_stopped",
  shareId: string,
  data: { users?: string } = {}
): Promise<void> {
  return recordActivity({
    actorId,
    action,
    entityType: "assistant_share",
    entityId: shareId,
    data,
  });
}

/** Takes a person off the caller's share; the last one ends it (`stopped`). */
export async function removeShareRecipient(
  input: z.infer<typeof removeShareRecipientInputSchema>
): Promise<{ stopped: boolean }> {
  const { conversation, userId } = await ownConversation(input.conversationId);
  const share = await findShareOfConversation(conversation.id);
  if (!share) notFound();
  const { stopped } = await takeOff(share.id, input.userId);
  if (stopped) await logShare(userId, "assistant.share_stopped", share.id);
  return { stopped };
}

/**
 * Replaces the copy with the chat as it is now. Its people stay, those who
 * may not open the new copy included: they are refused when they open it.
 */
export async function updateShare(
  conversationId: string
): Promise<{ copiedAt: string }> {
  const { conversation, userId } = await ownConversation(conversationId);
  const shared = await sharedCopyOf(conversation.id);
  if (!shared) notFound();
  const { id: shareId } = shared.share;
  const { detail, copy } = await requireCopy(conversation.id);
  const files = await copyFiles(detail, copy.content, userId);
  const replaced = await storingFiles(conversation.id, files, () =>
    replaceShareCopy(shareId, { ...copy, files })
  );
  if (!replaced || replaced === "changed") {
    await removeFiles(files);
    if (!replaced) notFound();
    throw await refusal(409, "assistant.busy");
  }
  await deleteStoredObjects(replaced.removedKeys);
  await logShare(userId, "assistant.share_updated", shareId);
  // The copy's time is the database's.
  const updated = await findShare(shareId);
  if (!updated) notFound();
  return { copiedAt: updated.copiedAt.toISOString() };
}

/** Ends the chat's share, if it has one. */
export async function stopSharing(
  conversationId: string
): Promise<{ id: string }> {
  const { conversation, userId } = await ownConversation(conversationId);
  const share = await findShareOfConversation(conversation.id);
  // Of two stops at once, only the one that ended it is logged.
  if (share && (await endShare(share.id))) {
    await logShare(userId, "assistant.share_stopped", share.id);
  }
  return { id: conversation.id };
}

/** What others shared with the caller and they can open now, newest first. */
export async function listShared(): Promise<{ items: SharedChatItem[] }> {
  const { user } = await requireAssistantGate();
  const shares = await openableShares(
    user.id,
    await sharesWithRecipient(user.id)
  );
  if (shares.length === 0) return { items: [] };
  const owners = new Map(
    (await shareUsers([...new Set(shares.map((s) => s.ownerId))])).map((u) => [
      u.id,
      u.name,
    ])
  );
  return {
    items: shares.map((share) => ({
      id: share.id,
      title: share.title,
      owner: owners.get(share.ownerId) ?? "",
      sharedAt: share.sharedAt.toISOString(),
    })),
  };
}

const isId = (id: string) => uuidSchema.safeParse(id).success;

/**
 * A shared chat for someone it is open to, its owner included. Anything else
 * is the same 404. What was on screen for a question links to its page only
 * while the reader may open it.
 */
export async function getShared(shareId: string): Promise<SharedChat> {
  const { user } = await requireAssistantGate();
  const share = isId(shareId) ? await openShare(user.id, shareId) : null;
  if (!share) notFound();
  const { messages } = share.content;
  const [[owner], subjects] = await Promise.all([
    shareUsers([share.ownerId]),
    describeSubjects(
      await accessScopeFromSession(),
      messages.flatMap((m) => m.subject ?? [])
    ),
  ]);
  const filesOf = Map.groupBy(share.files, (f) => f.messageId);
  return {
    id: share.id,
    title: share.title,
    owner: owner?.name ?? "",
    copiedAt: share.copiedAt.toISOString(),
    messages: messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      status: message.status,
      stopped: message.stopped,
      parts: message.parts,
      sources: message.sources,
      toolCalls: message.toolCalls,
      attachmentCount: message.attachmentCount,
      context: message.context,
      // Described in the order they were collected above.
      subject: message.subject ? (subjects.shift() ?? null) : null,
      createdAt: message.createdAt,
      files: (filesOf.get(message.id) ?? []).map(
        ({ id, filename, mediaType, size }) => ({
          id,
          filename,
          mediaType,
          size,
        })
      ),
    })),
  };
}

/** Takes the caller off a share they were given; the last one ends it. */
export async function leaveShare(shareId: string): Promise<{ id: string }> {
  const { user } = await requireAssistantGate();
  if (!isId(shareId)) notFound();
  const { removed } = await takeOff(shareId, user.id);
  if (!removed) notFound();
  return { id: shareId };
}

/**
 * A file of a shared chat, as a download, for someone the chat is open to. It
 * must be in the copy they were checked for, not only in one before it.
 */
export async function downloadSharedFile(fileId: string): Promise<Response> {
  const { user } = await requireAssistantGate();
  const found = isId(fileId) ? await findShareFile(fileId) : null;
  const share = found && (await openShare(user.id, found.shareId));
  const file = share?.files.find((f) => f.id === found?.id);
  if (!file) notFound();
  return fileDownload(file);
}
