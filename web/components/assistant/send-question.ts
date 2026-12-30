import type { QueryClient } from "@tanstack/react-query";
import {
  createConversation,
  getAllowanceQuery,
  getConversationQuery,
  listConversationsQuery,
  sendMessage,
} from "@/web/api/assistant";
import { ApiError } from "@/web/api/client";
import { refetchChanged } from "@/web/query-client";
import { composerDrafts, NEW_CHAT } from "./composer-drafts";

/**
 * Reads again what asking in a chat changes, and nothing of the page beside
 * it: the chat (which it resolves with), the chat lists (order, title, last
 * context), the allowance, and the approvals, since a new question ends those
 * the last answer still waited for.
 */
export function refreshChat(
  queryClient: QueryClient,
  conversationId: string
): Promise<void> {
  for (const queryKey of [
    listConversationsQuery().queryKey,
    getAllowanceQuery().queryKey,
    ["approvals"],
  ]) {
    void queryClient.invalidateQueries({ queryKey });
  }
  return queryClient.invalidateQueries({
    queryKey: getConversationQuery(conversationId).queryKey,
  });
}

/**
 * Sends a question into a chat, or as the first one of a new chat (`chat`: how
 * to make it), and resolves with the chat's id once the chat was read again.
 * The chat made for a first question that then failed is kept in New chat's
 * draft, so whichever box sends it again uses that one instead of leaving an
 * empty chat behind. Resolves with null when the user signed out meanwhile:
 * nothing may then be written or opened for the next one.
 */
export async function sendQuestion(
  queryClient: QueryClient,
  chat: string | { temporary: boolean },
  question: Omit<Parameters<typeof sendMessage>[0], "conversationId">
): Promise<string | null> {
  const session = composerDrafts.session();
  const signedOut = () => composerDrafts.session() !== session;
  let id: string;
  if (typeof chat === "string") {
    id = chat;
  } else {
    const { temporary } = chat;
    const { created } = composerDrafts.get(NEW_CHAT);
    if (created?.temporary === temporary) {
      id = created.id;
    } else {
      ({ id } = await createConversation({ temporary }));
      if (signedOut()) return null;
      composerDrafts.update(NEW_CHAT, (d) => ({
        ...d,
        created: { id, temporary },
      }));
    }
  }
  try {
    await sendMessage({ conversationId: id, ...question });
  } catch (error) {
    if (!signedOut()) {
      // Without a code it may be the chat itself that is gone (deleted in
      // another tab): the next try makes a new one.
      if (error instanceof ApiError && error.status === 404 && !error.code) {
        composerDrafts.forgetCreated(id);
      }
      void refreshChat(queryClient, id);
      // What the page shows (the label came from it) was deleted since it was
      // read: the page finds out now, not at its next refetch.
      if (
        error instanceof ApiError &&
        error.code === "assistant.subject_gone"
      ) {
        void refetchChanged(queryClient, { except: "assistant" });
      }
    }
    throw error;
  }
  if (signedOut()) return null;
  composerDrafts.forgetCreated(id);
  await refreshChat(queryClient, id);
  return signedOut() ? null : id;
}
