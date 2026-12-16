// @vitest-environment happy-dom
import type { JSONContent } from "@tiptap/core";
import { beforeAll, describe, expect, it } from "vitest";
import { createSlashStore } from "@/components/editor/slash-menu";
import { buildEditorExtensions } from "@/lib/knowledge-editor-extensions";

// A mention in the comment editor is stored as a person link
// `[@Display Name](/people/<id>)`: the server's mention notifications
// (lib/mentions.ts) and the Jira push read the id, not Tiptap's
// `[@ id="…" label="…"]` shortcode.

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

const ADA = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const mention = (label: string, id = ADA) => ({
  type: "mention",
  attrs: { id, label },
});

describe("comment mentions", () => {
  it("serializes a mention as a person link", () => {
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
    expect(e.getMarkdown()).toBe(
      `Thanks [@Alice Example](/people/${ADA}) for the fix`
    );
    e.destroy();
  });

  it("serializes the chosen person's full name", () => {
    const e = editor();
    e.commands.setContent({
      type: "doc",
      content: [{ type: "paragraph", content: [mention("Ana Maria")] }],
    });
    expect(e.getMarkdown()).toBe(`[@Ana Maria](/people/${ADA})`);
    e.destroy();
  });

  it("leaves markdown without mentions unchanged", () => {
    const e = editor("**bold** and @Someone typed by hand");
    expect(e.getMarkdown()).toBe("**bold** and @Someone typed by hand");
    e.destroy();
  });

  it("parses a person link back into a mention node", () => {
    const e = editor(`Hi [@Ada Lovelace](/people/${ADA}), see this`);
    const para = (e.getJSON().content?.[0]?.content ?? []) as JSONContent[];
    expect(para.map((n) => n.type)).toEqual(["text", "mention", "text"]);
    expect(para[1]?.attrs).toMatchObject({ id: ADA, label: "Ada Lovelace" });
    expect(e.getMarkdown()).toBe(
      `Hi [@Ada Lovelace](/people/${ADA}), see this`
    );
    e.destroy();
  });

  it("escapes brackets in a label and reads them back", () => {
    const e = editor();
    e.commands.setContent({
      type: "doc",
      content: [{ type: "paragraph", content: [mention("Ada [x] (b)")] }],
    });
    const md = e.getMarkdown();
    expect(md).toBe(`[@Ada \\[x\\] (b)](/people/${ADA})`);
    const back = editor(md);
    const [node] = (back.getJSON().content?.[0]?.content ??
      []) as JSONContent[];
    expect(node?.attrs).toMatchObject({
      id: ADA,
      label: "Ada [x] (b)",
    });
    e.destroy();
    back.destroy();
  });

  it("keeps a plain link and plain @text as they are", () => {
    const e = editor("[docs](/people/x) and @Ada typed by hand");
    expect(
      e.getJSON().content?.[0]?.content?.some((n) => n.type === "mention")
    ).toBe(false);
    expect(e.getMarkdown()).toContain("@Ada typed by hand");
    e.destroy();
  });
});
