import { queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { api, NO_REFETCH, type PostJson } from "@/web/api/client";

// Sharing the assistant's chats: a frozen copy for chosen people. Every call
// returns plain data, so a refusal rejects with an ApiError (rule 2 of
// web/api/client.ts's error contract) whose `code` the `assistantErrors`
// messages word (`assistant.busy`, `assistant.share_not_allowed`, …).
//
// Every change is NO_REFETCH: it shows only in the dialog and the chat lists.
// The caller invalidates getShareQuery, listConversationsQuery or
// listSharedChatsQuery itself.

const routes = api.api.assistant;
type Body<K extends keyof typeof routes> = PostJson<typeof routes, K>;

/**
 * The caller's chat: its share (null when not shared), why it cannot be
 * shared or updated now (`refusal`), the files that go along, what an update
 * would hold (`next`) and the people, each with why they could not open it.
 */
export async function getShare(conversationId: string) {
  return parseResponse(routes["get-share"].$get({ query: { conversationId } }));
}

export const getShareQuery = (conversationId: string) =>
  queryOptions({
    queryKey: ["assistant", "getShare", conversationId],
    queryFn: () => getShare(conversationId),
  });

/** A chat shared with the caller, or their own; 404 when not open to them. */
export async function getSharedChat(shareId: string) {
  return parseResponse(routes["get-shared"].$get({ query: { shareId } }));
}

/** The reads of every shared chat: for an owner's change, by no share id. */
export const SHARED_CHATS_KEY = ["assistant", "getSharedChat"] as const;

export const getSharedChatQuery = (shareId: string) =>
  queryOptions({
    queryKey: [...SHARED_CHATS_KEY, shareId],
    queryFn: () => getSharedChat(shareId),
  });

/** What others shared with the caller and they can open now: `{ items }`. */
export async function listSharedChats() {
  return parseResponse(routes["list-shared"].$get());
}

export const listSharedChatsQuery = () =>
  queryOptions({
    queryKey: ["assistant", "listSharedChats"],
    queryFn: listSharedChats,
  });

/**
 * Shares the caller's chat with 1 to 50 people, or adds them to its share;
 * refused with `assistant.share_not_allowed` when one may not open it.
 */
export async function shareConversation(input: Body<"share-conversation">) {
  return parseResponse(
    routes["share-conversation"].$post({ json: input }, NO_REFETCH)
  );
}

/** `{ stopped: true }` when it was the last person: the share is gone. */
export async function removeShareRecipient(
  input: Body<"remove-share-recipient">
) {
  return parseResponse(
    routes["remove-share-recipient"].$post({ json: input }, NO_REFETCH)
  );
}

/** Replaces the copy with the chat as it is now. */
export async function updateShare(conversationId: string) {
  return parseResponse(
    routes["update-share"].$post({ json: { conversationId } }, NO_REFETCH)
  );
}

/** Takes the chat back from everyone and deletes the copy. */
export async function stopSharing(conversationId: string) {
  return parseResponse(
    routes["stop-sharing"].$post({ json: { conversationId } }, NO_REFETCH)
  );
}

/** Gives up a chat shared with the caller. */
export async function leaveShare(shareId: string) {
  return parseResponse(
    routes["leave-share"].$post({ json: { shareId } }, NO_REFETCH)
  );
}

/** Where a file of a shared chat downloads, by its id in that chat. */
export const sharedFileUrl = (id: string) =>
  `/api/assistant/shared-files/${id}`;

export type ShareState = Awaited<ReturnType<typeof getShare>>;
export type SharePerson = ShareState["people"][number];
export type SharedChat = Awaited<ReturnType<typeof getSharedChat>>;
export type SharedChatMessage = SharedChat["messages"][number];
export type SharedChatItem = Awaited<
  ReturnType<typeof listSharedChats>
>["items"][number];
