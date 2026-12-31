import type { QueryClient } from "@tanstack/react-query";
import type { ChatMessage } from "@/lib/chat/types";
import {
  addReaction,
  chatConversationsQuery,
  deleteMessage,
  editMessage,
  markRead,
  markThreadRead,
  removeReaction,
  setMuted,
} from "@/web/api/chat";
import { ApiError } from "@/web/api/client";
import {
  refreshChatLists,
  removeMessage,
  syncMessage,
  syncRoot,
} from "./chat-live";

// The user's own changes to chat, except sending (use-send-message). Each
// resolves once the change shows, without waiting for its live event, which
// does not come while Valkey is down. Each rejects with the ApiError.

/** After a refusal the message is read again: it may have changed or gone. */
async function changing<T>(
  client: QueryClient,
  message: ChatMessage,
  write: () => Promise<T>
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof ApiError && error.status < 500) {
      void syncMessage(client, message);
    }
    throw error;
  }
}

export async function editChatMessage(
  client: QueryClient,
  message: ChatMessage,
  body: string
): Promise<void> {
  await changing(client, message, () => editMessage({ id: message.id, body }));
  await syncMessage(client, message);
}

export async function deleteChatMessage(
  client: QueryClient,
  message: ChatMessage
): Promise<void> {
  const { removed } = await changing(client, message, () =>
    deleteMessage(message.id)
  );
  await Promise.all([
    removed ? removeMessage(client, message) : syncMessage(client, message),
    syncRoot(client, message),
  ]);
}

/** Adds the user's reaction, or takes it back. */
export async function reactToChatMessage(
  client: QueryClient,
  message: ChatMessage,
  emoji: string,
  on: boolean
): Promise<void> {
  const write = on ? addReaction : removeReaction;
  await changing(client, message, () => write({ id: message.id, emoji }));
  await syncMessage(client, message);
}

/** The channel is read up to this message; its threads are not. */
export async function markChatRead(
  client: QueryClient,
  conversationId: string,
  messageId: string
): Promise<void> {
  await markRead({ conversationId, messageId });
  refreshChatLists(client);
}

export async function markChatThreadRead(
  client: QueryClient,
  rootId: string,
  messageId: string
): Promise<void> {
  await markThreadRead({ rootId, messageId });
  refreshChatLists(client);
}

/** Resolves once the conversation list shows it. */
export async function setChatMuted(
  client: QueryClient,
  conversationId: string,
  muted: boolean
): Promise<void> {
  await setMuted({ conversationId, muted });
  await client.invalidateQueries({
    queryKey: chatConversationsQuery().queryKey,
  });
}
