import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import {
  type AccessScope,
  AccessScopeError,
  accessScopeForUser,
  accessScopesOfActiveUsers,
  roleOn,
  scopedProjectFilter,
} from "@/lib/access-scope";
import { db } from "@/lib/db";
import {
  type ChatConversation,
  type ChatFileRow,
  type ChatMessageRow,
  chatConversations,
  chatFileColumns,
  chatFiles,
  chatMembers,
  chatMessageColumns,
  chatMessages,
} from "@/lib/db/schema";
import { uuidSchema } from "@/lib/validation";
import { notFound } from "@/server/errors";

// Who may open a team chat conversation. Everything that reads or writes chat
// goes through here: one conversation through openConversation (or
// openMessage or openFile), a list through openConversationsFilter. The rule is asked on
// every request and never stored, and a conversation somebody may not open
// answers the same 404 as one that does not exist.

/**
 * A conversation with what the rule needs. `memberIds` are the members of a
 * direct one whose account still exists, deactivated ones included; they
 * never grow. Empty for the other kinds.
 */
export type OpenConversation = ChatConversation & {
  memberIds: readonly string[];
};

/** What the rule looks at. */
export type ConversationAccess = Pick<
  OpenConversation,
  "kind" | "projectId" | "memberIds"
>;

/**
 * Whose a conversation is: General is everybody's, a project's belongs to
 * those who can see the project, a direct one to its members whatever anybody
 * else's role is. Any kind added later is nobody's.
 */
function belongsTo(
  scope: AccessScope,
  { kind, projectId, memberIds }: ConversationAccess
): boolean {
  if (kind === "general") return true;
  if (kind === "project") return roleOn(scope, projectId) !== null;
  if (kind === "direct") return memberIds.includes(scope.userId);
  return false;
}

/**
 * Whether the person is at it themselves: no administrator acting as them, and
 * no agent, whose scope has no session. Direct conversations exist only then.
 */
export const isOwnSession = (scope: AccessScope) => scope.isActingAs === false;

/** The rule for one request: what belongs to the person, in their session. */
export function mayOpen(
  scope: AccessScope,
  conversation: ConversationAccess
): boolean {
  if (conversation.kind === "direct" && !isOwnSession(scope)) return false;
  return belongsTo(scope, conversation);
}

/** The direct conversations mayOpen opens, as a condition; null for none. */
export function openDirectFilter(scope: AccessScope): SQL | null {
  if (!isOwnSession(scope)) return null;
  const mine = db
    .select({ id: chatMembers.conversationId })
    .from(chatMembers)
    .where(eq(chatMembers.userId, scope.userId));
  return sql`(${chatConversations.kind} = 'direct' and ${inArray(chatConversations.id, mine)})`;
}

/** The channels mayOpen opens, and no direct conversation, as a condition. */
export const openChannelsFilter = (scope: AccessScope): SQL | undefined =>
  or(
    eq(chatConversations.kind, "general"),
    and(
      eq(chatConversations.kind, "project"),
      scopedProjectFilter(scope, chatConversations.projectId)
    )
  );

/**
 * mayOpen as a condition on `chat_conversations`. With direct conversations it
 * is a union and no `or`: Postgres takes an `or` with a subquery for half the
 * table, and compiles the then costly-looking list for longer than it runs.
 */
export function openConversationsFilter(scope: AccessScope): SQL | undefined {
  const channels = openChannelsFilter(scope);
  const direct = openDirectFilter(scope);
  if (!direct) return channels;
  return inArray(
    chatConversations.id,
    unionAll(
      db
        .select({ id: chatConversations.id })
        .from(chatConversations)
        .where(channels),
      db
        .select({ id: chatConversations.id })
        .from(chatConversations)
        .where(direct)
    )
  );
}

async function withMembers(
  conversation: ChatConversation
): Promise<OpenConversation> {
  if (conversation.kind !== "direct") return { ...conversation, memberIds: [] };
  const members = await db
    .select({ userId: chatMembers.userId })
    .from(chatMembers)
    .where(eq(chatMembers.conversationId, conversation.id));
  return { ...conversation, memberIds: members.map((m) => m.userId) };
}

/** The conversation, or a 404 when it is missing or closed to the scope. */
export async function openConversation(
  scope: AccessScope,
  conversationId: string
): Promise<OpenConversation> {
  if (!uuidSchema.safeParse(conversationId).success) notFound();
  const conversation = await findConversation(conversationId);
  if (!(conversation && mayOpen(scope, conversation))) notFound();
  return conversation;
}

/**
 * A message or reply with its conversation, or a 404 when it is missing or in
 * a conversation closed to the scope. A deleted one is still returned.
 */
export async function openMessage(
  scope: AccessScope,
  messageId: string
): Promise<{ message: ChatMessageRow; conversation: OpenConversation }> {
  if (!uuidSchema.safeParse(messageId).success) notFound();
  const [row] = await db
    .select({ message: chatMessageColumns, conversation: chatConversations })
    .from(chatMessages)
    .innerJoin(
      chatConversations,
      eq(chatConversations.id, chatMessages.conversationId)
    )
    .where(eq(chatMessages.id, messageId))
    .limit(1);
  const conversation = row && (await withMembers(row.conversation));
  if (!(conversation && mayOpen(scope, conversation))) notFound();
  return { message: row.message, conversation };
}

/**
 * A file with its conversation, or a 404: it opens with its message while that
 * is not deleted, and before it is sent for its uploader only.
 */
export async function openFile(
  scope: AccessScope,
  fileId: string
): Promise<{ file: ChatFileRow; conversation: OpenConversation }> {
  if (!uuidSchema.safeParse(fileId).success) notFound();
  const [row] = await db
    .select({ file: chatFileColumns, conversation: chatConversations })
    .from(chatFiles)
    .innerJoin(
      chatConversations,
      eq(chatConversations.id, chatFiles.conversationId)
    )
    .leftJoin(chatMessages, eq(chatMessages.id, chatFiles.messageId))
    .where(
      and(
        eq(chatFiles.id, fileId),
        or(
          and(isNotNull(chatMessages.id), isNull(chatMessages.deletedAt)),
          // One with a position was sent, and its message is gone.
          and(
            isNull(chatFiles.messageId),
            isNull(chatFiles.position),
            eq(chatFiles.uploaderId, scope.userId)
          )
        )
      )
    )
    .limit(1);
  const conversation = row && (await withMembers(row.conversation));
  if (!(conversation && mayOpen(scope, conversation))) notFound();
  return { file: row.file, conversation };
}

let scopesAsked: ReturnType<typeof accessScopesOfActiveUsers> | undefined;

/**
 * accessScopesOfActiveUsers, read once for all that ask in the same moment: a
 * stored message is announced and noticed at once. The read starts after the
 * last of them asked, so nobody gets an older answer than one of their own.
 */
export function accessScopesAskedTogether(): Promise<Map<string, AccessScope>> {
  scopesAsked ??= Promise.resolve().then(() => {
    scopesAsked = undefined;
    return accessScopesOfActiveUsers();
  });
  return scopesAsked;
}

/** The active users whose conversation it is right now. */
export async function conversationAudience(
  conversation: ConversationAccess
): Promise<string[]> {
  return audienceIn(await accessScopesOfActiveUsers(), conversation);
}

/**
 * Whether the person is in the conversationAudience right now. For work
 * without a session: a push to their own devices is as much theirs as their
 * session, which mayOpen asks for.
 */
export async function isInAudience(
  userId: string,
  conversation: ConversationAccess
): Promise<boolean> {
  try {
    const scope = await accessScopeForUser(userId);
    return audienceIn(new Map([[userId, scope]]), conversation).length > 0;
  } catch (error) {
    // Deleted or deactivated.
    if (error instanceof AccessScopeError) return false;
    throw error;
  }
}

/** The conversation with its members, for a job; null when it is gone. */
export async function findConversation(
  id: string
): Promise<OpenConversation | null> {
  const [found] = await db
    .select()
    .from(chatConversations)
    .where(eq(chatConversations.id, id))
    .limit(1);
  return found ? withMembers(found) : null;
}

/**
 * conversationAudience, among the scopes of the active users that were read
 * already (accessScopesOfActiveUsers).
 */
export function audienceIn(
  scopes: ReadonlyMap<string, AccessScope>,
  conversation: ConversationAccess
): string[] {
  return [...scopes.values()]
    .filter((scope) => belongsTo(scope, conversation))
    .map((scope) => scope.userId);
}
