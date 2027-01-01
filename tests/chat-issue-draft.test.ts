// @vitest-environment happy-dom
import { fromMarkdown } from "mdast-util-from-markdown";
import { beforeAll, describe, expect, it } from "vitest";
import { createSlashStore } from "@/components/editor/slash-menu";
import { markdownToRichText } from "@/lib/jira/adf";
import {
  buildEditorExtensions,
  editorMarkdown,
} from "@/lib/knowledge-editor-extensions";
import { mentionedUserIds, mentionLinkPattern } from "@/lib/mentions";
import { issueInputSchema } from "@/lib/validation";
import { issueDraft } from "@/web/components/chat/issue-draft";
import { escapeText } from "@/web/components/chat/markdown-edits";

// What "Create issue" on a chat message fills the form with.

const LINK = {
  label: "Message in chat",
  url: "https://menara.test/en/chat?m=1",
};
const TAIL = `[${LINK.label}](${LINK.url})`;
const draft = (text: string, name = "ACME") =>
  issueDraft({ text, name, links: [LINK] });

describe("an issue from a message", () => {
  it("has the first line as its title, the text, and the link below", () => {
    expect(draft("Import fails  \nSince Monday.\n\nAnd again.")).toEqual({
      title: "Import fails",
      description: `Import fails  \nSince Monday.\n\nAnd again.\n\n${TAIL}`,
    });
  });

  it.each([
    ["**Import** _fails_ for ~~all~~", "Import fails for all"],
    ["***Both* of** them", "Both of them"],
    ["## Import `a_b*c*` fails", "Import a_b*c* fails"],
    ["> - [ ] Import fails", "Import fails"],
    ["1. Import fails", "Import fails"],
    ["See [the *run*](https://example.com/a_(b)) now", "See the run now"],
    ["<https://example.com/a>", "https://example.com/a"],
    // As the editor writes what was typed.
    [
      "2\\*3 \\[x\\] snake\\_case a &lt; b &amp; c",
      "2*3 [x] snake_case a < b & c",
    ],
    [
      "5 * 3 and 2 * 4, ~5 min, snake_case_name",
      "5 * 3 and 2 * 4, ~5 min, snake_case_name",
    ],
    ["&nbsp;\n\n---\n\nImport fails\\", "Import fails"],
    ["```log\nERROR: no space left\n```", "ERROR: no space left"],
    ["فشل **الاستيراد**", "فشل الاستيراد"],
  ])("takes the markup from the title of %j", (text, title) => {
    expect(draft(text).title).toBe(title);
  });

  it("names people without mentioning them", () => {
    const id = "01900000-0000-7000-8000-000000000001";
    const { title, description } = draft(
      `[@Dana \\[QA\\]](/people/${id}) please look`
    );
    expect(title).toBe("Dana [QA] please look");
    expect(description).toBe(`Dana \\[QA\\] please look\n\n${TAIL}`);
  });

  describe("with links to people", () => {
    let Editor: typeof import("@tiptap/react").Editor;
    beforeAll(async () => {
      ({ Editor } = await import("@tiptap/react"));
    });
    /** What the form's editor makes of it, and would save. */
    const edited = (content: string) => {
      const editor = new Editor({
        extensions: buildEditorExtensions("", "", {
          mention: { store: createSlashStore() },
        }),
        content,
        contentType: "markdown",
      });
      const found = {
        document: JSON.stringify(editor.getJSON()),
        saved: editorMarkdown(editor),
      };
      editor.destroy();
      return found;
    };
    const A = "/people/01900000-0000-7000-8000-00000000000a";
    const B = "/people/01900000-0000-7000-8000-00000000000b";
    const HERE = window.location.origin;
    const body = (text: string) => draft(text).description.split("\n\n[Me")[0];

    it.each([
      [`[@Dana](<${A}>) saw it`, "Dana saw it"],
      [`[@Dana](${A} "x") saw it`, "Dana saw it"],
      [`[@Dana](${A}/) saw it`, "Dana saw it"],
      [`[@Dana](${A}?x=1#y) saw it`, "Dana saw it"],
      [`[@Dana](${HERE}${A}) saw it`, "Dana saw it"],
      [`[@Dana](${HERE}/en${A}) saw it`, "Dana saw it"],
      [`[@Dana](/p&#101;ople${A.slice(7)}) saw it`, "Dana saw it"],
      [`[@Dana][1] saw it\n\n[1]: ${A}`, "Dana saw it"],
      [`[@Dana][] saw it\n\n[@dana]: ${A}`, "Dana saw it"],
      [`[@Dana] saw it\n\n[@dana]: <${A}>\n  "x"`, "Dana saw it"],
      [`[**@Dana**](${A}) saw it`, "**Dana** saw it"],
      [`[\\@Dana](${A}) saw it`, "Dana saw it"],
      [`[&#64;Dana](${A}) saw it`, "Dana saw it"],
      [`[their profile](${A}) says so`, "their profile says so"],
      [`![@Dana](${A}) saw it`, "Dana saw it"],
      [`> - [@Dana](${A}) saw it`, "> - Dana saw it"],
      [`- [ ] [@Dana](${A}) looks`, "- [ ] Dana looks"],
      [`| a |\n| - |\n| [@Dana](${A}) |`, "| a |\n| - |\n| Dana |"],
      [`See ${HERE}${A}.`, `See \`${HERE}${A}\`.`],
      [`See <${HERE}${A}>.`, `See \`${HERE}${A}\`.`],
      // A name that would be a link again with what is around it.
      [`[[@@Dana](${A})](${B})`, `[Dana\\](${B})`],
      [`[@Eka]![(${B})](${A})`, `[@Eka\\](${B})`],
    ])("names them alone: %s", (text, left) => {
      expect(body(text)).toBe(left);
    });

    it("leaves code alone but for a mention", () => {
      const code = "`[x](/a) \\\\] <b>`\n\n```\n[x][y](z) @Eka\n```";
      expect(body(`${code}\n\n\`[@Dana](${A})\`, ask [@Eka](${B})`)).toBe(
        `${code}\n\n\`Dana\`, ask Eka`
      );
    });

    it.each([
      `[[@@Dana](${A})](${B})`,
      `[@[@[@Dana](${A})](${A})](${B})`,
      `[@Eka]![(${B})](${A})`,
      `[@Eka][@Dana](${A})(${B})`,
      `[@Dana][1]\n\n[1]: ${A}\n[1]: ${B}`,
      `<a href="${A}">@Dana</a> saw it`,
      `<div><a href="${A}">@Dana</a></div>`,
      `<div>\n[@Dana](${A})\n</div>`,
      `<b title="[@Dana](${A})">x</b>`,
      `<!-- [@Dana](${A})`,
      `<!-- -->[@Dana](${A})`,
      `\\[@Dana](${A})`,
      `[@Dana\n](${A})`,
      `[@Dana](\n${A}\n)`,
      `See ${HERE}${A} and [${HERE}${A}](${HERE}${A})`,
      // The end of the code is cut off.
      `\`[@Dana](${A}) ${"x".repeat(20_000)}\``,
      `[@Dana](${A}) `.repeat(350),
    ])("the editor finds nobody in %s", (text) => {
      const { title, description } = draft(text);
      const { document, saved } = edited(description);
      expect(document).not.toContain('"type":"mention"');
      expect(document).not.toMatch(/"href":"[^"]*\/people\//);
      for (const markdown of [title, description, saved]) {
        expect(mentionedUserIds(markdown)).toEqual([]);
      }
      expect(document).toContain(LINK.url);
      expect(description.length).toBeLessThanOrEqual(20_000);
    });
  });

  describe("saved unchanged", () => {
    const A = "01900000-0000-7000-8000-00000000000a";
    const B = "01900000-0000-7000-8000-00000000000b";
    const D = `[@Dana](/people/${A})`;
    const accounts = new Map([
      [A, "account-a"],
      [B, "account-b"],
    ]);
    const expectNobody = (text: string) => {
      const made = draft(text);
      for (const markdown of [made.title, made.description]) {
        expect(markdown, text).not.toMatch(mentionLinkPattern("i"));
        const sent = markdownToRichText(markdown, "cloud", {
          accountByUserId: accounts,
        });
        expect(JSON.stringify(sent), text).not.toContain('"type":"mention"');
      }
      expect(made.description.endsWith(TAIL), text).toBe(true);
      expect(made.description.length).toBeLessThanOrEqual(20_000);
    };

    it.each([
      `[x]: ${D}`,
      `[^x]: ${D}`,
      `\`\`\`${D}\na\n\`\`\``,
      `~~~ ${D}\na\n~~~`,
      `> [x]: ${D}`,
      `> \`\`\`${D}\n> a`,
      `> \`\`\`\n> ${D}`,
      `\`${D}\``,
      `[[@@Dana](/people/${A})](/people/${B})`,
      `[@[@[@Dana](/people/${A})](/people/${A})](/people/${B})`,
      `[@Eka]![(/people/${B})](/people/${A})`,
      // Jira's converter joins the lines of a paragraph.
      `[@Dana\\\n](/people/${A})`,
      `> [@Dana\\\n> x](/people/${A})`,
      `<div title="${D}">${D}</div>`,
      `<!-- ${D}`,
      `- `.repeat(5_000) + D,
    ])("mentions nobody: %s", expectNobody);

    it("mentions nobody in any mixture", () => {
      const parts = [
        ..."[]()!@\\`<>*_:",
        "\n",
        "\n\n",
        "\\\n",
        "> ",
        "- ",
        "    ",
        "```",
        "~~~",
        "[x]: ",
        "[^x]: ",
        "[@Dana]",
        "[@",
        "](",
        `(/people/${A})`,
        `/people/${B}`,
        D,
        D,
        "**",
        "<b>",
        "text ",
      ];
      let seed = 20_270_102;
      const pick = () => {
        // mulberry32
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return parts[((t ^ (t >>> 14)) >>> 0) % parts.length];
      };
      for (let i = 0; i < 600; i++) {
        expectNobody(Array.from({ length: 2 + (i % 12) }, pick).join(""));
      }
    });
  });

  it.each([
    ["", "report.pdf"],
    ["---", "report.pdf"],
    ["![](https://example.com/a.png)", "report.pdf"],
  ])("is named after what it is given when %j has no words", (text, name) => {
    expect(draft(text, name).title).toBe(name);
  });

  it("is the link alone without a text", () => {
    expect(draft("").description).toBe(TAIL);
  });

  it.each([
    ["letters", "a".repeat(20_000)],
    // 11 and 4 characters each, never cut in two.
    ["families", "👨‍👩‍👧‍👦".repeat(2_000)],
    ["flags", "🇮🇩".repeat(5_000)],
  ])("fits the form, and still has the link, with %s", (_, text) => {
    const { title, description } = draft(text);
    expect(title.length).toBeLessThanOrEqual(300);
    expect(title).toMatch(/…$/);
    expect(title.slice(0, -1)).toBe(text.slice(0, title.length - 1));
    const unit = text.startsWith("a") ? 1 : text.startsWith("🇮") ? 4 : 11;
    expect((title.length - 1) % unit).toBe(0);
    expect(description.endsWith(`…\n\n${TAIL}`)).toBe(true);
    const input = {
      projectId: "01900000-0000-7000-8000-000000000001",
      title,
      description,
    };
    expect(issueInputSchema.safeParse(input).success).toBe(true);
  });

  it("keeps the link out of a code block that was cut or left open", () => {
    expect(draft("Log:\n```\nERROR").description).toBe(
      `Log:\n\`\`\`\nERROR\n\`\`\`\n\n${TAIL}`
    );
    const long = draft(`~~~\n${"line\n".repeat(4_000)}~~~`).description;
    expect(long.length).toBeLessThanOrEqual(20_000);
    expect(long).toMatch(/\n~~~\n\n\[Message in chat\]\([^)]*\)$/);
  });

  it.each([
    ["inline code in three backticks", "```a``` fails\nagain", false],
    ["a fence with a line like an opening one", "```\na\n```js\nb", true],
    ["a fence on a list marker's line", "- ```\n  a", false],
    ["a closed fence there", "- ```\n  a\n  ```", false],
    ["a fence in a quote", "> ```\n> a", false],
    ["a shorter fence inside", "````\n```\na", true],
    ["a comment", "<!-- a", false],
  ])("keeps the link out of %s", (_, text, isOpen) => {
    const { description } = draft(text);
    const fence = /^`{3,}/.exec(text)?.[0];
    if (!text.startsWith("<")) {
      expect(description).toBe(
        isOpen ? `${text}\n${fence}\n\n${TAIL}` : `${text}\n\n${TAIL}`
      );
    }
    const last = fromMarkdown(description).children.at(-1);
    expect(last).toMatchObject({
      type: "paragraph",
      children: [{ type: "link", url: LINK.url }],
    });
  });

  it.each(["- ", "1. ", "> ", ">", "-\t", "> - "])(
    "takes a text nested as deep as %j allows for a plain one",
    (text) => {
      const started = performance.now();
      const { title, description } = draft(`${text.repeat(5_000)}a`);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(title.startsWith(text.trim())).toBe(true);
      expect(fromMarkdown(description).children).toMatchObject([
        { type: "paragraph" },
        { type: "paragraph", children: [{ type: "link", url: LINK.url }] },
      ]);
    }
  );

  it.each(["[", "*a", "`", "_a ", "<https://", "\\", "[a](", "> ", "<a "])(
    "takes no longer for a text made of %j than to show it",
    (text) => {
      const started = performance.now();
      draft(text.repeat(20_000 / text.length));
      expect(performance.now() - started).toBeLessThan(5_000);
    }
  );
});

it("escapes a plain text so that it reads the same", () => {
  const text = "Deploy failed: *Dev_1* · [a]<b> & c\\d · v1.2_3~rc#4|`x`";
  expect(draft(escapeText(text)).title).toBe(text);
});
