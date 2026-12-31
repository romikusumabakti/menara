import { and, eq, or, type SQL } from "drizzle-orm";
import {
  type AccessScope,
  accessScopesOfActiveUsers,
  roleOn,
  scopedProjectFilter,
} from "@/lib/access-scope";
import { db } from "@/lib/db";
import {
  type ChatConversation,
  type ChatMessageRow,
  chatConversations,
  chatMessages,
} from "@/lib/db/schema";
import { uuidSchema } from "@/lib/validation";
import { notFound } from "@/server/errors";

// Who may open a team chat conversation. Everything that reads or writes chat
// goes through here: one conversation through openConversation (or
// openMessage), a list through openConversationsFilter. The rule is asked on
// every request and never stored, and a conversation somebody may not open
// answers the same 404 as one that does not exist.

/**
 * The rule: General is everybody's, a project's conversation belongs to those
 * who can see the project. Direct conversations have no members yet, so they
 * are closed to everyone, as is any kind added later.
 */
export function mayOpen(
  scope: AccessScope,
  conversation: Pick<ChatConversation, "kind" | "projectId">
): boolean {
  if (conversation.kind === "general") return true;
  if (conversation.kind === "project") {
    return roleOn(scope, conversation.projectId) !== null;
  }
  return false;
}

/** mayOpen as a condition on `chat_conversations`. */
export function openConversationsFilter(scope: AccessScope): SQL | undefined {
  return or(
    eq(chatConversations.kind, "general"),
    and(
      eq(chatConversations.kind, "project"),
      scopedProjectFilter(scope, chatConversations.projectId)
    )
  );
}

/** The conversation, or a 404 when it is missing or closed to the scope. */
export async function openConversation(
  scope: AccessScope,
  conversationId: string
): Promise<ChatConversation> {
  if (!uuidSchema.safeParse(conversationId).success) notFound();
  const [conversation] = await db
    .select()
    .from(chatConversations)
    .where(eq(chatConversations.id, conversationId))
    .limit(1);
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
): Promise<{ message: ChatMessageRow; conversation: ChatConversation }> {
  if (!uuidSchema.safeParse(messageId).success) notFound();
  const [row] = await db
    .select({ message: chatMessages, conversation: chatConversations })
    .from(chatMessages)
    .innerJoin(
      chatConversations,
      eq(chatConversations.id, chatMessages.conversationId)
    )
    .where(eq(chatMessages.id, messageId))
    .limit(1);
  if (!(row && mayOpen(scope, row.conversation))) notFound();
  return row;
}

/** The active users who may open the conversation right now. */
export async function conversationAudience(
  conversation: ChatConversation
): Promise<string[]> {
  return audienceIn(await accessScopesOfActiveUsers(), conversation);
}

/** conversationAudience, among scopes that were read already. */
export function audienceIn(
  scopes: ReadonlyMap<string, AccessScope>,
  conversation: Pick<ChatConversation, "kind" | "projectId">
): string[] {
  return [...scopes.values()]
    .filter((scope) => mayOpen(scope, conversation))
    .map((scope) => scope.userId);
}
