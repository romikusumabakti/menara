import {
  type AccessScope,
  accessScopeFromSession,
  accessScopesOfActiveUsers,
  projectRoleIn,
} from "@/lib/access-scope";
import { requireSession } from "@/lib/auth-session";
import {
  audienceIn,
  conversationAudience,
  isOwnSession,
  type OpenConversation,
  openConversation,
  openMessage,
} from "@/lib/chat/access";
import { announceChat } from "@/lib/chat/announce";
import { publishBellChange } from "@/lib/chat/bus";
import { issueIdsIn } from "@/lib/chat/cards";
import { clearFiles, filesOn } from "@/lib/chat/files";
import {
  bellChange,
  clearReadNotice,
  noticeChat,
  noticeHolders,
  tellBells,
} from "@/lib/chat/notices";
import {
  type SearchFilter,
  type SearchOptions,
  SearchTimeoutError,
  searchMessages,
} from "@/lib/chat/search";
import { searchInTurn } from "@/lib/chat/search-turns";
import {
  MAX_SEARCH_LENGTH,
  MAX_SEARCH_WORDS,
  searchWords,
} from "@/lib/chat/search-words";
import {
  deleteReaction,
  ensureConversations,
  findOrStartDirect,
  findSentMessage,
  insertMessage,
  insertReaction,
  isAnyActive,
  listActivePeople,
  listChatPeople,
  listFollowedThreads,
  listIssueDiscussions,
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
  threadMarker,
  toChatMessages,
  updateMessage,
} from "@/lib/chat/store";
import type {
  ChatConversationSummary,
  ChatIssueDiscussions,
  ChatMessage,
  ChatMessagePage,
  ChatPerson,
  ChatSearchResult,
  ChatThreadList,
  ChatThreadPage,
  ChatVia,
  ReactionSummary,
} from "@/lib/chat/types";
import type { ChatMessageRow } from "@/lib/db/schema";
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
  return readMessages(conversation, cursor, limit, scope);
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
  const [message] = await toChatMessages([row], scope);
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
  const [root, ...messages] = await toChatMessages([row, ...rows], scope);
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
    scope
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

const DISCUSSIONS_PER_PAGE = 10;

export async function listDiscussions(
  issueId: string,
  before: string | undefined
): Promise<ChatIssueDiscussions> {
  return listDiscussionsFor(await accessScopeFromSession(), issueId, before);
}

/**
 * "Discussed in chat" of an issue the scope may see: the messages that name
 * it in the channels they may open, never one of a direct conversation.
 */
export async function listDiscussionsFor(
  scope: AccessScope,
  issueId: string,
  before: string | undefined
): Promise<ChatIssueDiscussions> {
  if (!(await projectRoleIn(scope, { issueId }))) notFound();
  return listIssueDiscussions(scope, issueId, before, DISCUSSIONS_PER_PAGE);
}

const SEARCHES_PER_MINUTE = 60;

export type ChatSearchInput = { q: string } & SearchFilter;

export async function searchChat(
  input: ChatSearchInput,
  signal?: AbortSignal
): Promise<ChatSearchResult> {
  return searchChatFor(await accessScopeFromSession(), input, signal);
}

/**
 * The messages with all the words of `q`, in their text or in the name of one
 * of their files, in the conversations the scope may open. One whose `signal`
 * gives up before its turn is not run.
 */
export async function searchChatFor(
  scope: AccessScope,
  { q, ...filter }: ChatSearchInput,
  signal?: AbortSignal,
  options?: Pick<SearchOptions, "hiding">
): Promise<ChatSearchResult> {
  if (filter.conversationId) {
    await openConversation(scope, filter.conversationId);
  }
  const words = searchWords(q);
  if (words === "tooShort") throw await refusal("chatSearchTooShort");
  if (words === "tooLong") {
    throw await refusal("chatSearchTooLong", {
      characters: MAX_SEARCH_LENGTH,
      words: MAX_SEARCH_WORDS,
    });
  }
  const quota = await consumeMinuteQuota(
    `chat:search:${scope.userId}`,
    SEARCHES_PER_MINUTE
  );
  if (!quota.ok) {
    throw await refusal("chatSearchRateLimited", {
      retryAfterSeconds: quota.retryAfterSeconds,
    });
  }
  try {
    const result = await searchInTurn(
      scope.userId,
      () => searchMessages(scope, words, filter, options),
      signal
    );
    if (result) return result;
  } catch (error) {
    if (!(error instanceof SearchTimeoutError)) throw error;
    throw await refusal("chatSearchTooSlow");
  }
  throw await refusal("chatSearchBusy");
}

export async function listCandidates(): Promise<ChatPerson[]> {
  return listCandidatesFor(await accessScopeFromSession());
}

/**
 * Whom the person can start a direct conversation with: everybody else with
 * an active account, for staff too. Only what chat shows of a person.
 */
export async function listCandidatesFor(
  scope: AccessScope
): Promise<ChatPerson[]> {
  return listActivePeople(scope.userId);
}

// Writes. What a refusal says is decided in this order: a conversation that
// is closed to the person (404), an administrator acting as them, a direct
// conversation nobody else is left in, the input.

const REFUSALS = {
  chatImpersonation: 403,
  chatNoOneLeft: 403,
  chatNotAuthor: 403,
  chatMessageDeleted: 409,
  chatRootDeleted: 409,
  chatMessageEmpty: 400,
  chatMessageTooLong: 400,
  chatPersonUnavailable: 400,
  chatFileInvalid: 400,
  chatTooManyFiles: 409,
  attachmentTooLarge: 413,
  attachmentUploadFailed: 502,
  attachmentUnavailable: 502,
  chatRateLimited: 429,
  chatSearchBusy: 429,
  chatSearchRateLimited: 429,
  chatSearchTooLong: 400,
  chatSearchTooShort: 400,
  // No 5xx: the browser would ask again at once.
  chatSearchTooSlow: 422,
  chatStartRateLimited: 429,
  chatTooManyUploads: 429,
  chatUploadRateLimited: 429,
  invalidEmoji: 400,
} as const;

/** The coded refusal, in the reader's language. */
export async function refusal(
  code: keyof typeof REFUSALS,
  params?: Record<string, number>
): Promise<CodedHTTPException> {
  const t = await getServerTranslator("actionErrors");
  return new CodedHTTPException(REFUSALS[code], code, t(code, params), params);
}

/**
 * Nobody speaks for somebody else: refuses the write of an administrator who
 * is acting as the person. `open` runs first, so a closed conversation stays
 * the same 404 for them.
 */
export async function refuseWhileActingAs(open: () => Promise<unknown>) {
  if (!(await requireSession()).session.impersonatedBy) return;
  await open();
  throw await refusal("chatImpersonation");
}

/**
 * A direct conversation is read-only while the others are all deactivated or
 * deleted: no sending, uploading, editing or reacting. Deleting one's own messages, read
 * markers and mute go on.
 */
export async function refuseWhenAlone(
  scope: AccessScope,
  { kind, memberIds }: OpenConversation
) {
  if (kind !== "direct") return;
  const others = memberIds.filter((id) => id !== scope.userId);
  if (!(await isAnyActive(others))) throw await refusal("chatNoOneLeft");
}

const STARTS_PER_MINUTE = 20;

export async function startDirect(
  userIds: readonly string[]
): Promise<{ id: string }> {
  return startDirectFor(await accessScopeFromSession(), userIds);
}

/**
 * The direct conversation of the person and these others, started when they
 * have none. Oneself, an unknown and a deactivated person are refused alike:
 * none of them is a candidate. Nobody hears of it before its first message.
 */
export async function startDirectFor(
  scope: AccessScope,
  userIds: readonly string[]
): Promise<{ id: string }> {
  if (scope.isActingAs) throw await refusal("chatImpersonation");
  // For an agent there are no direct conversations.
  if (!isOwnSession(scope)) notFound();
  const others = new Set(userIds.map((id) => id.toLowerCase()));
  if (others.has(scope.userId)) throw await refusal("chatPersonUnavailable");
  const quota = await consumeMinuteQuota(
    `chat:start-direct:${scope.userId}`,
    STARTS_PER_MINUTE
  );
  if (!quota.ok) {
    throw await refusal("chatStartRateLimited", {
      retryAfterSeconds: quota.retryAfterSeconds,
    });
  }
  const direct = await findOrStartDirect(others.add(scope.userId));
  if (direct === "unavailable") throw await refusal("chatPersonUnavailable");
  return direct;
}

export const MAX_MESSAGE_LENGTH = 20_000;

/** The text as it is stored; empty only beside files. */
async function messageBody(raw: string, hasFiles: boolean): Promise<string> {
  const body = raw.trim();
  if (!(body || hasFiles)) throw await refusal("chatMessageEmpty");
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
  conversation: OpenConversation,
  authorId: string
): Promise<string[]> {
  if (!body.includes("@")) return [];
  const scopes = await accessScopesOfActiveUsers();
  const people = await listChatPeople([...scopes.keys()]);
  const audience = new Set(audienceIn(scopes, conversation));
  return mentionedUsers(body, people)
    .map((person) => person.id)
    .filter((id) => id !== authorId && audience.has(id));
}

/**
 * The issues the text names, for their "Discussed in chat". Only those the
 * author may see: nobody puts a message on an issue that is closed to them.
 */
async function issuesIn(
  body: string,
  { kind }: OpenConversation,
  scope: AccessScope
): Promise<string[]> {
  return kind === "direct" ? [] : issueIdsIn(body, scope);
}

/** Tells the person's other tabs that they read or muted something. */
function announceOwn(
  userId: string,
  change: "read" | "muted",
  { id: conversationId, kind }: OpenConversation,
  rootId: string | null = null
): void {
  announceChat({
    userId,
    event: {
      conversationId,
      rootId,
      messageId: null,
      change,
      affectsUnread: true,
      ...(kind === "direct" && { direct: true }),
    },
  });
}

const WRITES_PER_MINUTE = 60;

/** Messages, edits and reactions (added or taken back) each have their own. */
async function takeFromQuota(
  kind: "send" | "edit" | "react",
  userId: string
): Promise<void> {
  const quota = await consumeMinuteQuota(
    `chat:${kind}:${userId}`,
    WRITES_PER_MINUTE
  );
  if (!quota.ok) {
    throw await refusal("chatRateLimited", {
      retryAfterSeconds: quota.retryAfterSeconds,
    });
  }
}

export type SendMessageInput = {
  conversationId: string;
  /** The message to reply to; a reply stands for its root. */
  rootId?: string;
  body: string;
  /** The browser's own id for the message: a retry sends the same one. */
  nonce: string;
  /** One's own unsent files of this conversation, in order. */
  fileIds?: readonly string[];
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
  input: SendMessageInput
): Promise<ChatMessage> {
  const conversation = await openConversation(scope, input.conversationId);
  // A retry of what is stored already is no new message: no quota, no checks.
  const earlier = await findSentMessage(scope.userId, input.nonce);
  if (earlier) return asSent(scope, conversation, earlier);
  const { row, announce } = await storeMessage(scope, conversation, input);
  try {
    return await asSent(scope, conversation, row);
  } finally {
    // After the answer's own queries, and whatever became of them.
    announce();
  }
}

/**
 * Sends for an agent, which the message says (`via`); no request can. An agent
 * has no nonce to try again with and would send twice, so nothing is read once
 * the message is stored: the answer is its row.
 */
export async function sendThroughAgentFor(
  scope: AccessScope,
  input: Pick<SendMessageInput, "conversationId" | "rootId" | "body">,
  via: ChatVia
): Promise<ChatMessageRow> {
  const conversation = await openConversation(scope, input.conversationId);
  const { row, announce } = await storeMessage(
    scope,
    conversation,
    { ...input, nonce: crypto.randomUUID() },
    via
  );
  announce();
  return row;
}

/** Checks and stores a message; `announce` then tells everybody, if it is new. */
async function storeMessage(
  scope: AccessScope,
  conversation: OpenConversation,
  {
    rootId,
    body: raw,
    nonce,
    fileIds = [],
  }: Omit<SendMessageInput, "conversationId">,
  via?: ChatVia
): Promise<{ row: ChatMessageRow; announce: () => void }> {
  const authorId = scope.userId;
  await refuseWhenAlone(scope, conversation);
  const body = await messageBody(raw, fileIds.length > 0);
  await takeFromQuota("send", authorId);
  const [mentioned, issueIds] = await Promise.all([
    mentionsIn(body, conversation, authorId),
    issuesIn(body, conversation, scope),
  ]);
  const stored = await insertMessage(
    {
      conversationId: conversation.id,
      memberIds: conversation.memberIds,
      authorId,
      body,
      nonce,
      replyTo: rootId,
      fileIds: [...new Set(fileIds.map((id) => id.toLowerCase()))],
      issueIds,
      via,
    },
    mentioned
  );
  if (stored === "gone") notFound();
  if (stored === "rootDeleted") throw await refusal("chatRootDeleted");
  if (stored === "badFile") throw await refusal("chatFileInvalid");
  const { row, isNew, readOthers, startsFollowing } = stored;
  const announce = () => {
    if (!isNew) return;
    announceChat({
      conversation,
      message: row,
      change: "created",
      // Their other tabs list the thread they follow now.
      affects: {
        exceptAuthor: readOthers || startsFollowing ? null : authorId,
      },
    });
    // A message in a channel concerns only whom it mentions.
    if (conversation.kind === "direct" || row.rootId || mentioned.length) {
      noticeChat({ conversation, message: row, push: true });
    }
    if (readOthers) {
      void clearReadNotice(authorId, conversation, row.rootId);
    }
  };
  return { row, announce };
}

/** The answer to a send into `conversation` whose nonce is on this row. */
async function asSent(
  scope: AccessScope,
  conversation: OpenConversation,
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
  const [message] = await toChatMessages([row], scope);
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

/** Only its author edits a message: its text, never its files. */
export async function editMessageFor(
  scope: AccessScope,
  id: string,
  raw: string
): Promise<ChatMessage> {
  const { message, conversation } = await openMessage(scope, id);
  await refuseWhenAlone(scope, conversation);
  if (message.authorId !== scope.userId) throw await refusal("chatNotAuthor");
  if (message.deletedAt) throw await refusal("chatMessageDeleted");
  const hasFiles = (await filesOn([message.id])).size > 0;
  const body = await messageBody(raw, hasFiles);
  await takeFromQuota("edit", scope.userId);
  const [mentioned, issueIds] = await Promise.all([
    mentionsIn(body, conversation, scope.userId),
    issuesIn(body, conversation, scope),
  ]);
  const stored = await updateMessage(message, body, mentioned, issueIds);
  if (stored === "gone") notFound();
  if (stored === "deleted") throw await refusal("chatMessageDeleted");
  const { row, changed, added, dropped } = stored;
  try {
    return await asSeenBy(scope, row);
  } finally {
    if (changed) {
      announceChat({
        conversation,
        message: row,
        change: "message",
        affects: { exceptAuthor: scope.userId },
      });
      // In a direct conversation a mention is nothing more.
      if (conversation.kind !== "direct") {
        if (added.length > 0) {
          noticeChat({ conversation, message: row, only: added, push: false });
        }
        void tellBells(conversation, dropped);
      }
    }
  }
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
  // What one wrote can go at any time, a pasted password above all.
  if (!own) await refuseWhenAlone(scope, conversation);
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
  // Read before: with the last reply of a deleted message its rows go too.
  const holders = await noticeHolders({
    conversationId: conversation.id,
    rootId: message.rootId,
  });
  const result = await removeMessage(message, activity);
  if (result === "gone") notFound();
  if (result === "deleted") throw await refusal("chatMessageDeleted");
  const { removed, withRoot, deadFiles } = result;
  // Behind the answer: nobody can open them any more, and what a slow storage
  // leaves is the sweep's.
  void clearFiles(deadFiles);
  void tellBells(conversation, holders);
  announceChat({
    conversation,
    message,
    change: removed ? "removed" : "message",
    affects: { exceptAuthor: message.authorId },
  });
  if (withRoot && message.rootId) {
    // Who followed the thread is gone with it, so everybody looks again.
    announceChat({
      conversation,
      message: { id: message.rootId, rootId: null },
      change: "removed",
      affects: { exceptAuthor: null },
    });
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
  await refuseWhenAlone(scope, conversation);
  const stored = normalizeEmoji(emoji);
  if (stored === null) throw await refusal("invalidEmoji");
  await takeFromQuota("react", scope.userId);
  const result = await insertReaction(message.id, scope.userId, stored);
  if (result === "gone") notFound();
  if (result === "deleted") throw await refusal("chatMessageDeleted");
  if (result.changed) announceReaction(conversation, message);
  return result.reactions;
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
  await refuseWhenAlone(scope, conversation);
  const stored = normalizeEmoji(emoji);
  if (stored === null) throw await refusal("invalidEmoji");
  await takeFromQuota("react", scope.userId);
  const result = await deleteReaction(message.id, scope.userId, stored);
  if (result.changed) announceReaction(conversation, message);
  return result.reactions;
}

function announceReaction(
  conversation: OpenConversation,
  message: ChatMessageRow
): void {
  announceChat({ conversation, message, change: "message", affects: "nobody" });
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
  const { userId } = scope;
  const result = await moveReadMarker(conversation, userId, messageId);
  if (result === "gone") notFound();
  if (result === "changed") {
    announceOwn(userId, "read", conversation);
    await clearReadNotice(userId, conversation, null);
  }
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
  const { message: root, conversation } = await openMessage(scope, rootId);
  if (root.rootId) notFound();
  const { userId } = scope;
  const result = await moveThreadMarker(
    root,
    conversation.kind,
    userId,
    messageId
  );
  if (result === "gone") notFound();
  if (result === "changed") {
    announceOwn(userId, "read", conversation, root.id);
    await clearReadNotice(userId, conversation, root.id);
  }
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
  const { userId } = scope;
  const result = await storeMuted(conversation.id, userId, muted);
  if (result === "gone") notFound();
  if (result === "changed") {
    announceOwn(userId, "muted", conversation);
    void publishBellChange([userId], bellChange(conversation.kind));
  }
  return { success: true };
}
