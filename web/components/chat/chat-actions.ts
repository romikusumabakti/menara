import type { QueryClient } from "@tanstack/react-query";
import type { ChatMessage } from "@/lib/chat/types";
import {
  addReaction,
  chatConversationsQuery,
  chatThreadsQuery,
  deleteMessage,
  editMessage,
  markRead,
  markThreadRead,
  removeReaction,
  setMuted,
} from "@/web/api/chat";
import {
  currentUser,
  learnFromRefusal,
  removeMessage,
  showDeleted,
  showRead,
  showThreadRead,
  syncHit,
  syncMessage,
  syncRoot,
} from "./chat-live";

// The user's own changes to chat, except sending (use-send-message). Each
// resolves once the change shows, without waiting for its live event, which
// does not come while Valkey is down. Each rejects with the ApiError.

/**
 * After a failure the message is read again: it may have changed or gone, or
 * the write was done and only its answer is missing.
 */
async function changing<T>(
  client: QueryClient,
  message: ChatMessage,
  write: () => Promise<T>
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    void syncMessage(client, message);
    void syncHit(client, message.id);
    learnFromRefusal(client, error);
    throw error;
  }
}

/** The last edit of each message that has no answer yet. */
const edits = new Map<string, Promise<unknown>>();

/** Edits of one message go one after the other: the last one is what stays. */
export async function editChatMessage(
  client: QueryClient,
  message: ChatMessage,
  body: string
): Promise<void> {
  const { id } = message;
  const user = currentUser(client)?.id;
  const before = edits.get(id);
  const edit = (async () => {
    // Whoever asked for the one before hears of its failure.
    await before?.catch(() => {});
    // Signed out meanwhile: nothing is sent for them in another session.
    if (currentUser(client)?.id !== user) throw new Error("Signed out");
    await changing(client, message, () => editMessage({ id, body }));
  })();
  edits.set(id, edit);
  try {
    await edit;
  } finally {
    if (edits.get(id) === edit) edits.delete(id);
  }
  void syncHit(client, id);
  await syncMessage(client, message);
}

export async function deleteChatMessage(
  client: QueryClient,
  message: ChatMessage
): Promise<void> {
  const { removed } = await changing(client, message, () =>
    deleteMessage(message.id)
  );
  showDeleted(client, message);
  await Promise.all([
    removed ? removeMessage(client, message) : syncMessage(client, message),
    syncRoot(client, message),
  ]);
}

/**
 * Adds the user's reaction, or takes it back. It may have waited for others:
 * it is sent only while `userId`, who asked for it, is still signed in.
 */
export async function reactToChatMessage(
  client: QueryClient,
  message: ChatMessage,
  emoji: string,
  on: boolean,
  userId: string | undefined
): Promise<void> {
  if (currentUser(client)?.id !== userId) throw new Error("Signed out");
  const write = on ? addReaction : removeReaction;
  await changing(client, message, () => write({ id: message.id, emoji }));
  await syncMessage(client, message);
}

/** The answer is for whoever asked: somebody else may be signed in by now. */
async function asCurrentUser(
  client: QueryClient,
  write: () => Promise<unknown>,
  show: () => void
): Promise<void> {
  const user = currentUser(client)?.id;
  await write();
  if (currentUser(client)?.id === user) show();
}

/**
 * The channel is read up to this message; its threads are not. The lists show
 * it as soon as this resolves.
 */
export async function markChatRead(
  client: QueryClient,
  conversationId: string,
  messageId: string
): Promise<void> {
  await asCurrentUser(
    client,
    () => markRead({ conversationId, messageId }),
    () => showRead(client, conversationId, messageId)
  );
}

export async function markChatThreadRead(
  client: QueryClient,
  rootId: string,
  messageId: string
): Promise<void> {
  await asCurrentUser(
    client,
    () => markThreadRead({ rootId, messageId }),
    () => showThreadRead(client, rootId, messageId)
  );
}

/** Resolves once the lists show it: what is unread in both depends on it. */
export async function setChatMuted(
  client: QueryClient,
  conversationId: string,
  muted: boolean
): Promise<void> {
  await setMuted({ conversationId, muted });
  await Promise.all(
    [chatConversationsQuery(), chatThreadsQuery()].map(({ queryKey }) =>
      client.invalidateQueries({ queryKey })
    )
  );
}
