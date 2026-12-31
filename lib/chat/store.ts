import { eq } from "drizzle-orm";
import type { DbExecutor } from "@/lib/db";
import { one } from "@/lib/db/one";
import { chatConversations } from "@/lib/db/schema";

/**
 * The id of the project's conversation, made when there is none. Creating a
 * project calls it in the same transaction. A project made by an older app
 * version on this schema has none until this runs.
 */
export async function ensureProjectConversation(
  tx: DbExecutor,
  projectId: string
): Promise<string> {
  await tx
    .insert(chatConversations)
    .values({ kind: "project", projectId })
    .onConflictDoNothing({ target: chatConversations.projectId });
  const conversation = one(
    await tx
      .select({ id: chatConversations.id })
      .from(chatConversations)
      .where(eq(chatConversations.projectId, projectId)),
    "conversation"
  );
  return conversation.id;
}
