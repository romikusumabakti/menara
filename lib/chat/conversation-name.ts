import type { ChatConversationSummary } from "./types";

/**
 * General in the reader's language; a channel has its project's name, a
 * direct conversation those of its other members.
 */
export function conversationName(
  {
    kind,
    project,
    people,
    deletedCount,
  }: Pick<
    ChatConversationSummary,
    "kind" | "project" | "people" | "deletedCount"
  >,
  words: { general: string; deletedUser: string; directUnnamed: string }
): string {
  if (kind !== "direct") return project?.name ?? words.general;
  const names = [
    ...people.map((person) => person.name),
    ...Array.from({ length: deletedCount }, () => words.deletedUser),
  ];
  // One that is not listed does not tell who is not active any more.
  return names.join(", ") || words.directUnnamed;
}
