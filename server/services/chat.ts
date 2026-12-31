import { type AccessScope, accessScopeFromSession } from "@/lib/access-scope";
import {
  conversationAudience,
  openConversation,
  openMessage,
} from "@/lib/chat/access";
import {
  ensureConversations,
  listChatPeople,
  listFollowedThreads,
  listOpenConversations,
  type PageCursor,
  readMessages,
  readReplies,
  type ThreadCursor,
  threadMarker,
  toChatMessages,
} from "@/lib/chat/store";
import type {
  ChatConversationSummary,
  ChatMessage,
  ChatMessagePage,
  ChatPerson,
  ChatThreadList,
  ChatThreadPage,
} from "@/lib/chat/types";
import { notFound } from "@/server/errors";

// Team chat for the signed-in person. Every core takes the scope and opens
// the conversation through lib/chat/access before it reads anything else.

const THREADS_PER_PAGE = 30;

export async function listConversations(): Promise<ChatConversationSummary[]> {
  return listConversationsFor(await accessScopeFromSession());
}

/**
 * The conversations the scope may open. One that is missing is made first:
 * a project created by an older app version has none.
 */
export async function listConversationsFor(
  scope: AccessScope
): Promise<ChatConversationSummary[]> {
  const found = await listOpenConversations(scope);
  const withChat = new Set(found.map((c) => c.project?.id));
  const missing = Object.keys(scope.projectRoles).filter(
    (projectId) => !withChat.has(projectId)
  );
  if (missing.length === 0 && found.some((c) => c.kind === "general")) {
    return found;
  }
  await ensureConversations(missing);
  return listOpenConversations(scope);
}

export async function getMessages(
  conversationId: string,
  cursor: PageCursor,
  limit: number
): Promise<ChatMessagePage> {
  return getMessagesFor(
    await accessScopeFromSession(),
    conversationId,
    cursor,
    limit
  );
}

export async function getMessagesFor(
  scope: AccessScope,
  conversationId: string,
  cursor: PageCursor,
  limit: number
): Promise<ChatMessagePage> {
  const conversation = await openConversation(scope, conversationId);
  return readMessages(conversation, cursor, limit, scope.userId);
}

/** A deleted message is kept only for its replies; without any it is gone. */
function isGone(message: ChatMessage): boolean {
  return message.deleted && message.replies === null;
}

export async function getMessage(id: string): Promise<ChatMessage> {
  return getMessageFor(await accessScopeFromSession(), id);
}

export async function getMessageFor(
  scope: AccessScope,
  id: string
): Promise<ChatMessage> {
  const { message: row } = await openMessage(scope, id);
  const [message] = await toChatMessages([row], scope.userId);
  if (!message || isGone(message)) notFound();
  return message;
}

export async function getThread(
  rootId: string,
  cursor: Pick<PageCursor, "before" | "after">,
  limit: number
): Promise<ChatThreadPage> {
  return getThreadFor(await accessScopeFromSession(), rootId, cursor, limit);
}

export async function getThreadFor(
  scope: AccessScope,
  rootId: string,
  cursor: Pick<PageCursor, "before" | "after">,
  limit: number
): Promise<ChatThreadPage> {
  const { message: row } = await openMessage(scope, rootId);
  // A reply starts no thread of its own.
  if (row.rootId) notFound();
  const [{ rows, ...more }, lastReadId] = await Promise.all([
    readReplies(row, cursor, limit),
    threadMarker(row.id, scope.userId),
  ]);
  const [root, ...messages] = await toChatMessages(
    [row, ...rows],
    scope.userId
  );
  if (!root || isGone(root)) notFound();
  return { root, messages, ...more, lastReadId };
}

export async function listThreads(
  before: ThreadCursor | null
): Promise<ChatThreadList> {
  return listThreadsFor(await accessScopeFromSession(), before);
}

export async function listThreadsFor(
  scope: AccessScope,
  before: ThreadCursor | null
): Promise<ChatThreadList> {
  const found = await listFollowedThreads(scope, before, THREADS_PER_PAGE + 1);
  const page = found.slice(0, THREADS_PER_PAGE);
  const roots = await toChatMessages(
    page.map((thread) => thread.root),
    scope.userId
  );
  const last = page.at(-1);
  return {
    threads: page.flatMap((thread, i) => {
      const root = roots[i];
      if (!root) return [];
      return [
        {
          root,
          conversationId: root.conversationId,
          unread: thread.unread,
          lastReplyAt: thread.lastReplyAt.toISOString(),
        },
      ];
    }),
    next:
      last && found.length > page.length
        ? formatThreadCursor({
            unread: last.unread > 0,
            lastReplyId: last.lastReplyId,
          })
        : null,
  };
}

/** `unread.<reply id>` or `read.<reply id>`; the route parses it back. */
function formatThreadCursor({ unread, lastReplyId }: ThreadCursor): string {
  return `${unread ? "unread" : "read"}.${lastReplyId}`;
}

export async function listPeople(
  conversationId: string
): Promise<ChatPerson[]> {
  return listPeopleFor(await accessScopeFromSession(), conversationId);
}

/** Who may open the conversation, for mentions. */
export async function listPeopleFor(
  scope: AccessScope,
  conversationId: string
): Promise<ChatPerson[]> {
  const conversation = await openConversation(scope, conversationId);
  return listChatPeople(await conversationAudience(conversation));
}
