import {
  type AccessScope,
  accessScopeFromSession,
  accessScopesOfActiveUsers,
} from "@/lib/access-scope";
import { requireSession } from "@/lib/auth-session";
import {
  conversationAudience,
  mayOpen,
  openConversation,
  openMessage,
} from "@/lib/chat/access";
import { publishChatEvent } from "@/lib/chat/bus";
import {
  deleteReaction,
  ensureConversations,
  findSentMessage,
  insertMessage,
  insertReaction,
  listChatPeople,
  listFollowedThreads,
  listOpenConversations,
  messageNames,
  moveReadMarker,
  moveThreadMarker,
  type PageCursor,
  readMessages,
  readReplies,
  removeMessage,
  storeMuted,
  type ThreadCursor,
  threadFollowers,
  threadMarker,
  toChatMessages,
  updateMessage,
} from "@/lib/chat/store";
import type {
  ChatConversationSummary,
  ChatMessage,
  ChatMessagePage,
  ChatPerson,
  ChatThreadList,
  ChatThreadPage,
  ReactionSummary,
} from "@/lib/chat/types";
import type { ChatConversation, ChatMessageRow } from "@/lib/db/schema";
import { normalizeEmoji } from "@/lib/emoji";
import { mentionedUsers } from "@/lib/mentions";
import { consumeMinuteQuota } from "@/lib/rate-limit";
import { CodedHTTPException, notFound } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";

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

// Writes. What a refusal says is decided in this order: a conversation that
// is closed to the person (404), an administrator acting as them, the input.

const REFUSALS = {
  chatImpersonation: 403,
  chatNotAuthor: 403,
  chatMessageDeleted: 409,
  chatRootDeleted: 409,
  chatMessageEmpty: 400,
  chatMessageTooLong: 400,
  chatRateLimited: 429,
  invalidEmoji: 400,
} as const;

/** The coded refusal, in the reader's language. */
async function refusal(
  code: keyof typeof REFUSALS,
  params?: Record<string, number>
): Promise<CodedHTTPException> {
  const t = await getServerTranslator("actionErrors");
  return new CodedHTTPException(REFUSALS[code], code, t(code), params);
}

/**
 * Nobody speaks for somebody else: refuses the write of an administrator who
 * is acting as the person. `open` runs first, so a closed conversation stays
 * the same 404 for them.
 */
async function refuseWhileActingAs(open: () => Promise<unknown>) {
  if (!(await requireSession()).session.impersonatedBy) return;
  await open();
  throw await refusal("chatImpersonation");
}

const MAX_MESSAGE_LENGTH = 20_000;

/** The text as it is stored. */
async function messageBody(raw: string): Promise<string> {
  const body = raw.trim();
  if (!body) throw await refusal("chatMessageEmpty");
  if (body.length > MAX_MESSAGE_LENGTH) {
    throw await refusal("chatMessageTooLong");
  }
  return body;
}

/**
 * The others the text mentions who may open the conversation, by id. Names
 * are matched against everybody active first: "@Ana Maria" is never Ana,
 * whoever of the two is in the conversation.
 */
async function mentionsIn(
  body: string,
  conversation: ChatConversation,
  authorId: string
): Promise<string[]> {
  if (!body.includes("@")) return [];
  const scopes = await accessScopesOfActiveUsers();
  const people = await listChatPeople([...scopes.keys()]);
  return mentionedUsers(body, people)
    .map((person) => person.id)
    .filter((id) => {
      const scope = scopes.get(id);
      return id !== authorId && scope && mayOpen(scope, conversation);
    });
}

// Live events, sent after the write is stored. They are hints: nothing waits
// for them, and one that fails is only logged.

/**
 * Whose unread state a change may touch: `nobody`'s, or that of everybody
 * who follows the thread (in the channel: everybody) but the message's
 * author. Null as author leaves nobody out.
 */
type Affects = "nobody" | { exceptAuthor: string | null };

/** Tells everybody who may open the conversation by now about a message. */
function announce(
  conversation: ChatConversation,
  message: Pick<ChatMessageRow, "id" | "rootId">,
  change: "message" | "removed",
  affects: Affects
): void {
  const work = async () => {
    const { id: messageId, rootId } = message;
    const [audience, followers] = await Promise.all([
      conversationAudience(conversation),
      rootId && affects !== "nobody" ? threadFollowers(rootId) : null,
    ]);
    const isAffected = (userId: string) =>
      affects !== "nobody" &&
      userId !== affects.exceptAuthor &&
      (!followers || followers.includes(userId));
    const event = {
      conversationId: conversation.id,
      rootId,
      messageId,
      change,
    };
    const groups = Map.groupBy(audience, isAffected);
    await Promise.all(
      [...groups].map(([affectsUnread, userIds]) =>
        publishChatEvent(userIds, { ...event, affectsUnread })
      )
    );
  };
  work().catch(logEventFailure);
}

/** Tells the person's other tabs that they read or muted something. */
function announceRead(
  userId: string,
  conversationId: string,
  rootId: string | null = null
): void {
  const work = async () =>
    publishChatEvent([userId], {
      conversationId,
      rootId,
      messageId: null,
      change: "read",
      affectsUnread: true,
    });
  work().catch(logEventFailure);
}

function logEventFailure(error: unknown): void {
  console.error("Chat event failed:", error);
}

const SENDS_PER_MINUTE = 60;

export type SendMessageInput = {
  conversationId: string;
  /** The message to reply to; a reply stands for its root. */
  rootId?: string;
  body: string;
  /** The browser's own id for the message: a retry sends the same one. */
  nonce: string;
};

export async function sendMessage(
  input: SendMessageInput
): Promise<ChatMessage> {
  const scope = await accessScopeFromSession();
  await refuseWhileActingAs(() =>
    openConversation(scope, input.conversationId)
  );
  return sendMessageFor(scope, input);
}

export async function sendMessageFor(
  scope: AccessScope,
  { conversationId, rootId, body: raw, nonce }: SendMessageInput
): Promise<ChatMessage> {
  const conversation = await openConversation(scope, conversationId);
  const authorId = scope.userId;
  // A retry of what is stored already is no new message: no quota, no checks.
  const earlier = await findSentMessage(authorId, nonce);
  if (earlier) return asSent(scope, conversation, earlier);
  const body = await messageBody(raw);
  const quota = await consumeMinuteQuota(
    `chat:send:${authorId}`,
    SENDS_PER_MINUTE
  );
  if (!quota.ok) {
    throw await refusal("chatRateLimited", {
      retryAfterSeconds: quota.retryAfterSeconds,
    });
  }
  const stored = await insertMessage(
    { conversationId: conversation.id, authorId, body, nonce, replyTo: rootId },
    await mentionsIn(body, conversation, authorId)
  );
  if (stored === "gone") notFound();
  if (stored === "rootDeleted") throw await refusal("chatRootDeleted");
  if (stored.isNew) {
    announce(conversation, stored.row, "message", { exceptAuthor: authorId });
  }
  return asSent(scope, conversation, stored.row);
}

/** The answer to a send into `conversation` whose nonce is on this row. */
async function asSent(
  scope: AccessScope,
  conversation: ChatConversation,
  stored: ChatMessageRow
): Promise<ChatMessage> {
  // Sent elsewhere before: only if that place is still open.
  if (stored.conversationId !== conversation.id) {
    await openMessage(scope, stored.id);
  }
  return asSeenBy(scope, stored);
}

async function asSeenBy(
  scope: AccessScope,
  row: ChatMessageRow
): Promise<ChatMessage> {
  const [message] = await toChatMessages([row], scope.userId);
  if (!message) notFound();
  return message;
}

export async function editMessage(
  id: string,
  body: string
): Promise<ChatMessage> {
  const scope = await accessScopeFromSession();
  await refuseWhileActingAs(() => openMessage(scope, id));
  return editMessageFor(scope, id, body);
}

/** Only its author edits a message. */
export async function editMessageFor(
  scope: AccessScope,
  id: string,
  raw: string
): Promise<ChatMessage> {
  const { message, conversation } = await openMessage(scope, id);
  if (message.authorId !== scope.userId) throw await refusal("chatNotAuthor");
  if (message.deletedAt) throw await refusal("chatMessageDeleted");
  const body = await messageBody(raw);
  const stored = await updateMessage(
    message,
    body,
    await mentionsIn(body, conversation, scope.userId)
  );
  if (stored === "gone") notFound();
  if (stored === "deleted") throw await refusal("chatMessageDeleted");
  announce(conversation, stored, "message", { exceptAuthor: scope.userId });
  return asSeenBy(scope, stored);
}

export async function deleteMessage(id: string): Promise<{ removed: boolean }> {
  const scope = await accessScopeFromSession();
  await refuseWhileActingAs(() => openMessage(scope, id));
  return deleteMessageFor(scope, id);
}

/**
 * Its author deletes a message, or an administrator in a channel, which
 * Activity records without the text. `removed` is false when it stays as a
 * deleted message because it has replies.
 */
export async function deleteMessageFor(
  scope: AccessScope,
  id: string
): Promise<{ removed: boolean }> {
  const { message, conversation } = await openMessage(scope, id);
  const own = message.authorId === scope.userId;
  const moderates = scope.orgRole === "admin" && conversation.kind !== "direct";
  if (!(own || moderates)) throw await refusal("chatNotAuthor");
  const activity = own
    ? null
    : {
        actorId: scope.userId,
        action: "chat.messageDeleted",
        entityType: "chatConversation",
        entityId: conversation.id,
        data: await messageNames(message, conversation),
      };
  const result = await removeMessage(message, activity);
  if (result === "gone") notFound();
  if (result === "deleted") throw await refusal("chatMessageDeleted");
  const { removed, withRoot } = result;
  announce(conversation, message, removed ? "removed" : "message", {
    exceptAuthor: message.authorId,
  });
  if (withRoot && message.rootId) {
    // Who followed the thread is gone with it, so everybody looks again.
    const root = { id: message.rootId, rootId: null };
    announce(conversation, root, "removed", { exceptAuthor: null });
  }
  return { removed };
}

export async function addReaction(
  id: string,
  emoji: string
): Promise<ReactionSummary[]> {
  const scope = await accessScopeFromSession();
  await refuseWhileActingAs(() => openMessage(scope, id));
  return addReactionFor(scope, id, emoji);
}

export async function addReactionFor(
  scope: AccessScope,
  id: string,
  emoji: string
): Promise<ReactionSummary[]> {
  const { message, conversation } = await openMessage(scope, id);
  const stored = normalizeEmoji(emoji);
  if (stored === null) throw await refusal("invalidEmoji");
  const reactions = await insertReaction(message.id, scope.userId, stored);
  if (reactions === "gone") notFound();
  if (reactions === "deleted") throw await refusal("chatMessageDeleted");
  announce(conversation, message, "message", "nobody");
  return reactions;
}

export async function removeReaction(
  id: string,
  emoji: string
): Promise<ReactionSummary[]> {
  const scope = await accessScopeFromSession();
  await refuseWhileActingAs(() => openMessage(scope, id));
  return removeReactionFor(scope, id, emoji);
}

/** Takes back one's own reaction; one that is not there changes nothing. */
export async function removeReactionFor(
  scope: AccessScope,
  id: string,
  emoji: string
): Promise<ReactionSummary[]> {
  const { message, conversation } = await openMessage(scope, id);
  const stored = normalizeEmoji(emoji);
  if (stored === null) throw await refusal("invalidEmoji");
  const reactions = await deleteReaction(message.id, scope.userId, stored);
  announce(conversation, message, "message", "nobody");
  return reactions;
}

export async function markRead(
  conversationId: string,
  messageId: string
): Promise<{ success: true }> {
  const scope = await accessScopeFromSession();
  await refuseWhileActingAs(() => openConversation(scope, conversationId));
  return markReadFor(scope, conversationId, messageId);
}

/** The channel's own messages up to this one are read; its threads are not. */
export async function markReadFor(
  scope: AccessScope,
  conversationId: string,
  messageId: string
): Promise<{ success: true }> {
  const conversation = await openConversation(scope, conversationId);
  if (!(await moveReadMarker(conversation.id, scope.userId, messageId))) {
    notFound();
  }
  announceRead(scope.userId, conversation.id);
  return { success: true };
}

export async function markThreadRead(
  rootId: string,
  messageId: string
): Promise<{ success: true }> {
  const scope = await accessScopeFromSession();
  await refuseWhileActingAs(() => openMessage(scope, rootId));
  return markThreadReadFor(scope, rootId, messageId);
}

export async function markThreadReadFor(
  scope: AccessScope,
  rootId: string,
  messageId: string
): Promise<{ success: true }> {
  const { message: root } = await openMessage(scope, rootId);
  if (root.rootId) notFound();
  if (!(await moveThreadMarker(root, scope.userId, messageId))) notFound();
  announceRead(scope.userId, root.conversationId, root.id);
  return { success: true };
}

export async function setMuted(
  conversationId: string,
  muted: boolean
): Promise<{ success: true }> {
  const scope = await accessScopeFromSession();
  await refuseWhileActingAs(() => openConversation(scope, conversationId));
  return setMutedFor(scope, conversationId, muted);
}

export async function setMutedFor(
  scope: AccessScope,
  conversationId: string,
  muted: boolean
): Promise<{ success: true }> {
  const conversation = await openConversation(scope, conversationId);
  if (!(await storeMuted(conversation.id, scope.userId, muted))) notFound();
  announceRead(scope.userId, conversation.id);
  return { success: true };
}
