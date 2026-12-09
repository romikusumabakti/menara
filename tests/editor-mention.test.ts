// @vitest-environment happy-dom
import { beforeAll, describe, expect, it } from "vitest";
import { createSlashStore } from "@/components/editor/slash-menu";
import { buildEditorExtensions } from "@/lib/knowledge-editor-extensions";

// A mention in the comment editor is stored as plain `@Display Name`: the
// server's mention notifications (lib/mentions.ts) and the Jira push read
// that text, not Tiptap's `[@ id="…" label="…"]` shortcode.

let Editor: typeof import("@tiptap/react").Editor;
beforeAll(async () => {
  ({ Editor } = await import("@tiptap/react"));
});

function editor(content = "") {
  return new Editor({
    extensions: buildEditorExtensions("", "", {
      mention: { store: createSlashStore() },
    }),
    content,
    contentType: "markdown",
  });
}

const mention = (label: string) => ({
  type: "mention",
  attrs: { id: `id-${label}`, label },
});

describe("comment mentions", () => {
  it("serializes a mention as @Name", () => {
    const e = editor();
    e.commands.setContent({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Thanks " },
            mention("Alice Example"),
            { type: "text", text: " for the fix" },
          ],
        },
      ],
    });
    expect(e.getMarkdown()).toBe("Thanks @Alice Example for the fix");
    e.destroy();
  });

  it("serializes the chosen person's full name", () => {
    const e = editor();
    e.commands.setContent({
      type: "doc",
      content: [{ type: "paragraph", content: [mention("Ana Maria")] }],
    });
    expect(e.getMarkdown()).toBe("@Ana Maria");
    e.destroy();
  });

  it("leaves markdown without mentions unchanged", () => {
    const e = editor("**bold** and @Someone typed by hand");
    expect(e.getMarkdown()).toBe("**bold** and @Someone typed by hand");
    e.destroy();
  });
});
