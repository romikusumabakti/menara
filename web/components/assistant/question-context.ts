import type { ConversationMessage } from "@/web/api/assistant";
import type { NamedEnvironment } from "./message-sources";

type Question = Pick<ConversationMessage, "context">;

// What an answer's sources need to know of its question, in a chat and in a
// shared copy of one.

/**
 * The question read project branches: a pinned project still there, or an
 * automatic question (it reads the branches of the projects it opens).
 */
export function isProjectBranches(question: Question | undefined) {
  const context = question?.context;
  return (
    context?.kind === "auto" ||
    (context?.kind === "project" && !context.deleted)
  );
}

/**
 * The environment the question asked about, if it did: its name then, and its
 * slug when it is still among the `environments` the caller sees.
 */
export function ownEnvironmentOf(
  question: Question | undefined,
  environments: { id: string; slug: string }[]
): NamedEnvironment | null {
  const context = question?.context;
  if (context?.kind !== "environment" || !context.label) return null;
  const known = environments.find((e) => e.id === context.environmentId);
  return { name: context.label, slug: known?.slug ?? null };
}
