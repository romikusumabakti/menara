export type TextEdit = { oldText: string; newText: string };

export type TextEditsResult =
  | { ok: true; content: string }
  | {
      ok: false;
      code: "editNoMatch" | "editAmbiguous" | "editEmpty";
      /** The zero-based position of the refused edit. */
      index: number;
    };

/**
 * Exact text replacement, the only way an agent edits a stored document: each
 * `oldText` must occur exactly once in the running text (edits apply in order).
 * It matches anywhere in `content`, so the caller must refuse it when the
 * agent's view hides any of that text (MCP update_document does). Pure; the
 * caller writes the result.
 */
export function applyTextEdits(
  content: string,
  edits: ReadonlyArray<TextEdit>
): TextEditsResult {
  let text = content;
  for (const [index, { oldText, newText }] of edits.entries()) {
    if (oldText === "") return { ok: false, code: "editEmpty", index };
    const first = text.indexOf(oldText);
    if (first === -1) return { ok: false, code: "editNoMatch", index };
    if (text.indexOf(oldText, first + 1) !== -1) {
      return { ok: false, code: "editAmbiguous", index };
    }
    text = text.slice(0, first) + newText + text.slice(first + oldText.length);
  }
  return { ok: true, content: text };
}
