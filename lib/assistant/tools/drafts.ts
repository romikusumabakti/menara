import type { DraftKind } from "../draft-store";
import { insertDraft, suggestDraftProject } from "../draft-store";
import type { AssistantViewer } from "../viewer";
import type { ToolResult } from "./code";

/**
 * propose_brd_draft / propose_jira_draft: the model's call input is the draft
 * itself (already validated against its stored shape by the dispatcher); the
 * tool stores it with the chat and returns only its id, so the model's own
 * call is the one copy of the text.
 */
export async function proposeDraftTool(
  ctx: { viewer: AssistantViewer; conversationId?: string },
  kind: DraftKind,
  content: Record<string, unknown>
): Promise<ToolResult<{ draftId: string; kind: DraftKind }>> {
  if (!ctx.conversationId) {
    return {
      ok: false,
      error: "drafts can only be saved from a chat",
      meta: {},
    };
  }
  const ids = ctx.viewer.projectIds;
  let projectId: string | null = null;
  try {
    // Preselected for the user to confirm; never a project they cannot see.
    projectId = await suggestDraftProject(
      ctx.conversationId,
      (id) => ids === "all" || ids.includes(id)
    );
  } catch {
    // Only a preselection: the user picks the project on the draft.
  }
  try {
    const draftId = await insertDraft({
      conversationId: ctx.conversationId,
      projectId,
      kind,
      content,
    });
    return { ok: true, data: { draftId, kind }, meta: { draftId } };
  } catch (error) {
    console.error(
      `[assistant] draft not saved: ${(error as Error)?.name ?? "unknown"}`
    );
    return {
      ok: false,
      error: "the draft was not saved; tell the user and offer to try again",
      meta: {},
    };
  }
}
