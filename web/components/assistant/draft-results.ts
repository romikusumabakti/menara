import type { AssistantPart } from "@/lib/assistant/turn-parts";

export type DraftResult = { draftId: string; kind: "brd" | "jira" };

const KIND_OF_TOOL = {
  propose_brd_draft: "brd",
  propose_jira_draft: "jira",
} as const;

/**
 * The drafts an answer saved through the propose_* tools, in order: only
 * calls that finished with a stored draft (their result metadata carries the
 * draft's id). A failed or unfinished call has none.
 */
export function draftResultsOf(
  parts: readonly AssistantPart[] | null | undefined
): DraftResult[] {
  const results: DraftResult[] = [];
  for (const part of parts ?? []) {
    if (part.type !== "dynamic-tool" || part.state !== "output-available") {
      continue;
    }
    const kind = KIND_OF_TOOL[part.toolName as keyof typeof KIND_OF_TOOL];
    const output = part.output as
      | { ok?: boolean; meta?: { draftId?: unknown } }
      | undefined;
    const draftId = output?.meta?.draftId;
    if (kind && output?.ok !== false && typeof draftId === "string") {
      results.push({ draftId, kind });
    }
  }
  return results;
}
