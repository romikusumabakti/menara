import { describe, expect, it } from "vitest";
import {
  adfToMarkdown,
  markdownToAdf,
  markdownToRichText,
  mediaMapFromRendered,
  richTextToMarkdown,
} from "@/lib/jira/adf";
import type { AdfNode } from "@/lib/jira/types";

const doc = (...content: AdfNode[]): AdfNode => ({
  type: "doc",
  content,
});
const text = (value: string, marks?: AdfNode["marks"]): AdfNode => ({
  type: "text",
  text: value,
  ...(marks ? { marks } : {}),
});

describe("adfToMarkdown", () => {
  it("renders paragraphs separated by a blank line", () => {
    expect(
      adfToMarkdown(
        doc(
          { type: "paragraph", content: [text("first")] },
          { type: "paragraph", content: [text("second")] }
        )
      )
    ).toBe("first\n\nsecond");
  });

  it("renders headings at their level, clamped to six", () => {
    expect(
      adfToMarkdown(
        doc(
          { type: "heading", attrs: { level: 2 }, content: [text("Scope")] },
          { type: "heading", attrs: { level: 9 }, content: [text("Deep")] }
        )
      )
    ).toBe("## Scope\n\n###### Deep");
  });

  it("applies emphasis marks", () => {
    expect(
      adfToMarkdown(
        doc({
          type: "paragraph",
          content: [
            text("bold", [{ type: "strong" }]),
            text(" and "),
            text("italic", [{ type: "em" }]),
            text(" and "),
            text("gone", [{ type: "strike" }]),
          ],
        })
      )
    ).toBe("**bold** and *italic* and ~~gone~~");
  });

  it("keeps inline code literal instead of nesting other marks inside it", () => {
    expect(
      adfToMarkdown(
        doc({
          type: "paragraph",
          content: [text("npm i", [{ type: "code" }, { type: "strong" }])],
        })
      )
    ).toBe("`npm i`");
  });

  it("wraps a link around the marks it carries", () => {
    expect(
      adfToMarkdown(
        doc({
          type: "paragraph",
          content: [
            text("docs", [
              { type: "strong" },
              { type: "link", attrs: { href: "https://x.test/a" } },
            ]),
          ],
        })
      )
    ).toBe("[**docs**](https://x.test/a)");
  });

  it("renders a code block with its language", () => {
    expect(
      adfToMarkdown(
        doc({
          type: "codeBlock",
          attrs: { language: "sql" },
          content: [text("select 1;")],
        })
      )
    ).toBe("```sql\nselect 1;\n```");
  });

  it("renders nested lists with aligned indentation", () => {
    const markdown = adfToMarkdown(
      doc({
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [
              { type: "paragraph", content: [text("outer")] },
              {
                type: "bulletList",
                content: [
                  {
                    type: "listItem",
                    content: [{ type: "paragraph", content: [text("inner")] }],
                  },
                ],
              },
            ],
          },
        ],
      })
    );
    expect(markdown).toBe("- outer\n  - inner");
  });

  it("numbers ordered lists from one", () => {
    expect(
      adfToMarkdown(
        doc({
          type: "orderedList",
          content: [
            {
              type: "listItem",
              content: [{ type: "paragraph", content: [text("a")] }],
            },
            {
              type: "listItem",
              content: [{ type: "paragraph", content: [text("b")] }],
            },
          ],
        })
      )
    ).toBe("1. a\n2. b");
  });

  it("promotes the first table row to a GFM header and escapes pipes", () => {
    const cell = (value: string): AdfNode => ({
      type: "tableCell",
      content: [{ type: "paragraph", content: [text(value)] }],
    });
    expect(
      adfToMarkdown(
        doc({
          type: "table",
          content: [
            { type: "tableRow", content: [cell("env"), cell("host")] },
            { type: "tableRow", content: [cell("qa"), cell("a|b")] },
          ],
        })
      )
    ).toBe("| env | host |\n| --- | --- |\n| qa | a\\|b |");
  });

  it("keeps the text of an unknown container instead of dropping it", () => {
    expect(
      adfToMarkdown(
        doc({
          type: "panel",
          attrs: { panelType: "warning" },
          content: [{ type: "paragraph", content: [text("careful")] }],
        })
      )
    ).toBe("careful");
  });

  it("renders a mention as its display text", () => {
    expect(
      adfToMarkdown(
        doc({
          type: "paragraph",
          content: [
            { type: "mention", attrs: { text: "@Budi", id: "acc-1" } },
            text(" please look"),
          ],
        })
      )
    ).toBe("@Budi please look");
  });

  it("renders a mention of a known account as a person link", () => {
    const mention: AdfNode = {
      type: "mention",
      attrs: { id: "acc-1", text: "@Ada" },
    };
    const md = (users?: Map<string, { id: string; name: string }>) =>
      adfToMarkdown(doc({ type: "paragraph", content: [mention] }), {
        usersByAccount: users,
      });
    expect(
      md(
        new Map([
          [
            "acc-1",
            {
              id: "00000000-0000-4000-8000-000000000001",
              name: "Ada Lovelace",
            },
          ],
        ])
      )
    ).toBe("[@Ada Lovelace](/people/00000000-0000-4000-8000-000000000001)");
    expect(md(new Map())).toBe("@Ada");
    expect(md()).toBe("@Ada");
  });

  it("treats a missing document as empty", () => {
    expect(adfToMarkdown(null)).toBe("");
    expect(adfToMarkdown(undefined)).toBe("");
  });
});

describe("richTextToMarkdown", () => {
  it("passes a Data Center wiki-markup string through unchanged", () => {
    expect(richTextToMarkdown("h1. Title\n* one")).toBe("h1. Title\n* one");
  });

  it("converts a Cloud ADF object", () => {
    expect(
      richTextToMarkdown(doc({ type: "paragraph", content: [text("hi")] }))
    ).toBe("hi");
  });

  it("maps null and undefined to an empty string", () => {
    expect(richTextToMarkdown(null)).toBe("");
    expect(richTextToMarkdown(undefined)).toBe("");
  });
});

describe("markdownToAdf", () => {
  it("emits one empty paragraph for empty input (ADF needs a block)", () => {
    expect(markdownToAdf("")).toEqual({
      type: "doc",
      version: 1,
      content: [{ type: "paragraph" }],
    });
  });

  it("parses headings", () => {
    const result = markdownToAdf("### Notes");
    expect(result.content?.[0]).toEqual({
      type: "heading",
      attrs: { level: 3 },
      content: [{ type: "text", text: "Notes" }],
    });
  });

  it("parses a fenced code block with its language", () => {
    const result = markdownToAdf("```ts\nconst a = 1;\n```");
    expect(result.content?.[0]).toEqual({
      type: "codeBlock",
      attrs: { language: "ts" },
      content: [{ type: "text", text: "const a = 1;" }],
    });
  });

  it("parses bullet and ordered lists into their ADF shapes", () => {
    expect(markdownToAdf("- a\n- b").content?.[0]?.type).toBe("bulletList");
    expect(markdownToAdf("1. a\n2. b").content?.[0]?.type).toBe("orderedList");
    expect(markdownToAdf("- a\n- b").content?.[0]?.content).toHaveLength(2);
  });

  it("parses inline marks, longest delimiter first", () => {
    const result = markdownToAdf("**bold** and *it* and `code`");
    expect(result.content?.[0]?.content).toEqual([
      { type: "text", text: "bold", marks: [{ type: "strong" }] },
      { type: "text", text: " and " },
      { type: "text", text: "it", marks: [{ type: "em" }] },
      { type: "text", text: " and " },
      { type: "text", text: "code", marks: [{ type: "code" }] },
    ]);
  });

  it("parses a link into a text node with a link mark", () => {
    const result = markdownToAdf("see [docs](https://x.test/a)");
    expect(result.content?.[0]?.content?.[1]).toEqual({
      type: "text",
      text: "docs",
      marks: [{ type: "link", attrs: { href: "https://x.test/a" } }],
    });
  });

  it("parses a horizontal rule and a blockquote", () => {
    expect(markdownToAdf("---").content?.[0]).toEqual({ type: "rule" });
    expect(markdownToAdf("> quoted").content?.[0]?.type).toBe("blockquote");
  });

  it("leaves unrecognized syntax as paragraph text rather than dropping it", () => {
    const result = markdownToAdf("| a | b |");
    expect(result.content?.[0]?.type).toBe("paragraph");
    expect(result.content?.[0]?.content?.[0]?.text).toBe("| a | b |");
  });
});

describe("round trip", () => {
  it("preserves the block structure people actually write", () => {
    const source = [
      "# Title",
      "",
      "Some **bold** text with a [link](https://x.test).",
      "",
      "- one",
      "- two",
      "",
      "```sh",
      "echo hi",
      "```",
    ].join("\n");
    expect(adfToMarkdown(markdownToAdf(source))).toBe(source);
  });
});

describe("markdownToRichText", () => {
  it("builds ADF for Cloud and passes the raw string for Data Center", () => {
    expect(markdownToRichText("hi", "cloud")).toMatchObject({ type: "doc" });
    expect(markdownToRichText("hi", "datacenter")).toBe("hi");
  });
});

describe("adfToMarkdown edge whitespace in marked text", () => {
  // Neighbors keep the paragraph trim from hiding the edge spaces.
  const render = (value: string, type: string) =>
    adfToMarkdown(
      doc({
        type: "paragraph",
        content: [text("<"), text(value, [{ type }]), text(">")],
      })
    );

  it("keeps trailing spaces outside strong", () => {
    expect(render("Objectives: ", "strong")).toBe("<**Objectives:** >");
  });

  it("keeps edge spaces outside em", () => {
    expect(render(" a ", "em")).toBe("< *a* >");
  });

  it("leaves whitespace-only text unmarked", () => {
    expect(render("  ", "strong")).toBe("<  >");
  });
});

describe("attachment media", () => {
  const attachments = [
    { id: "10001", filename: "shot.png" },
    { id: "10002", filename: "odd ]name_(1)*.png" },
  ];
  const single = (alt?: string): AdfNode => ({
    type: "mediaSingle",
    content: [
      {
        type: "media",
        attrs: { type: "file", id: "uuid", ...(alt ? { alt } : {}) },
      },
    ],
  });

  it("renders a known media node as an inline image", () => {
    expect(richTextToMarkdown(doc(single("shot.png")), { attachments })).toBe(
      "![shot.png](/api/issues/jira-attachments/10001/content?inline=1)"
    );
  });

  it("renders every media node of a group", () => {
    const group: AdfNode = {
      type: "mediaGroup",
      content: [
        { type: "media", attrs: { alt: "shot.png" } },
        { type: "media", attrs: { alt: "other.png" } },
      ],
    };
    expect(richTextToMarkdown(doc(group), { attachments })).toBe(
      "![shot.png](/api/issues/jira-attachments/10001/content?inline=1)\n\n_[attachment: other.png]_"
    );
  });

  it("names an unknown attachment", () => {
    expect(richTextToMarkdown(doc(single("gone.png")), { attachments })).toBe(
      "_[attachment: gone.png]_"
    );
    expect(richTextToMarkdown(doc(single("gone.png")))).toBe(
      "_[attachment: gone.png]_"
    );
  });

  it("keeps the generic marker when the media has no alt", () => {
    expect(richTextToMarkdown(doc(single()), { attachments })).toBe(
      "_[attachment in Jira]_"
    );
  });

  it("escapes a filename so it cannot break out of the construct", () => {
    expect(
      richTextToMarkdown(doc(single("odd ]name_(1)*.png")), { attachments })
    ).toBe(
      "![odd \\]name\\_(1)\\*.png](/api/issues/jira-attachments/10002/content?inline=1)"
    );
    expect(richTextToMarkdown(doc(single("a]_b*c\\d")))).toBe(
      "_[attachment: a\\]\\_b\\*c\\\\d]_"
    );
  });

  it("leaves Data Center wiki markup untouched", () => {
    expect(richTextToMarkdown("!shot.png!", { attachments })).toBe(
      "!shot.png!"
    );
  });
});

describe("markdownToAdf proxied images", () => {
  it("turns an image served by the attachment proxy into a plain marker", () => {
    const result = markdownToAdf(
      "see ![shot.png](/api/issues/jira-attachments/1/content?inline=1) here"
    );
    expect(result.content?.[0]?.content).toEqual([
      { type: "text", text: "see " },
      { type: "text", text: "[attachment: shot.png]" },
      { type: "text", text: " here" },
    ]);
  });

  it("unescapes the alt text", () => {
    const result = markdownToAdf(
      "![odd \\]name\\_(1)\\*.png](/api/issues/jira-attachments/10002/content?inline=1)"
    );
    expect(result.content?.[0]?.content).toEqual([
      { type: "text", text: "[attachment: odd ]name_(1)*.png]" },
    ]);
  });

  it("leaves other images as before", () => {
    const result = markdownToAdf("![logo](https://x.test/logo.png)");
    expect(result.content?.[0]?.content).toEqual([
      { type: "text", text: "!" },
      {
        type: "text",
        text: "logo",
        marks: [{ type: "link", attrs: { href: "https://x.test/logo.png" } }],
      },
    ]);
  });
});

describe("markdownToAdf mentions", () => {
  const accounts = new Map([["00000000-0000-4000-8000-000000000001", "acc-1"]]);

  it("turns a mention link of a mapped user into an ADF mention", () => {
    const result = markdownToAdf(
      "Hi [@Ada](/people/00000000-0000-4000-8000-000000000001) ok",
      {
        accountByUserId: accounts,
      }
    );
    expect(result.content?.[0]?.content).toEqual([
      { type: "text", text: "Hi " },
      { type: "mention", attrs: { id: "acc-1", text: "@Ada" } },
      { type: "text", text: " ok" },
    ]);
  });

  it("falls back to plain @Name without a mapping", () => {
    expect(
      markdownToAdf("[@Ada](/people/00000000-0000-4000-8000-000000000001)")
        .content?.[0]?.content
    ).toEqual([{ type: "text", text: "@Ada" }]);
    expect(
      markdownToAdf("[@Ada](/people/00000000-0000-4000-8000-000000000002)", {
        accountByUserId: accounts,
      }).content?.[0]?.content
    ).toEqual([{ type: "text", text: "@Ada" }]);
  });

  it("unescapes brackets in the label", () => {
    expect(
      markdownToAdf(
        "[@A \\[x\\]](/people/00000000-0000-4000-8000-000000000001)",
        { accountByUserId: accounts }
      ).content?.[0]?.content
    ).toEqual([{ type: "mention", attrs: { id: "acc-1", text: "@A [x]" } }]);
  });

  const U1 = "00000000-0000-4000-8000-000000000001";
  const content = (md: string) =>
    markdownToAdf(md, { accountByUserId: accounts }).content?.[0]?.content;

  it("keeps a mention inside strong as a bare mention", () => {
    expect(content(`**cc [@Ada](/people/${U1})**`)).toEqual([
      { type: "text", text: "cc ", marks: [{ type: "strong" }] },
      { type: "mention", attrs: { id: "acc-1", text: "@Ada" } },
    ]);
  });

  it("keeps a mention inside underscore emphasis", () => {
    expect(content(`_see [@Ada](/people/${U1}) now_`)).toEqual([
      { type: "text", text: "see ", marks: [{ type: "em" }] },
      { type: "mention", attrs: { id: "acc-1", text: "@Ada" } },
      { type: "text", text: " now", marks: [{ type: "em" }] },
    ]);
  });

  it("does not treat snake_case underscores as emphasis around a mention", () => {
    expect(content(`user_id [@Ada](/people/${U1}) iuran_amount`)).toEqual([
      { type: "text", text: "user_id " },
      { type: "mention", attrs: { id: "acc-1", text: "@Ada" } },
      { type: "text", text: " iuran_amount" },
    ]);
  });

  it("leaves Data Center text as plain @Name", () => {
    expect(
      markdownToRichText(
        "cc [@Ada](/people/00000000-0000-4000-8000-000000000001) now",
        "datacenter",
        {
          accountByUserId: accounts,
        }
      )
    ).toBe("cc @Ada now");
  });
});

describe("comment media resolved by media id", () => {
  const ISSUE = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
  const FILE_MEDIA = "aaaa1111-2222-4333-8444-555566667777";
  const IMAGE_MEDIA = "bbbb1111-2222-4333-8444-555566667777";
  const COMMENT_URL =
    "https://acme.atlassian.net/browse/BETA-7?focusedCommentId=19001";
  // The shape Jira Cloud returns with expand=renderedBody: the media id and
  // the attachment content URL sit on the same element.
  const RENDERED = [
    `<p><span class="nobr"><a href="/rest/api/3/attachment/content/20361"`,
    ` data-attachment-name="Simulation.xlsx" data-attachment-type="file"`,
    ` data-media-services-type="file" data-media-services-id="${FILE_MEDIA}"`,
    ` rel="noreferrer">Simulation.xlsx</a></span></p>`,
    `<p><span class="image-wrap"><img`,
    ` src="/rest/api/3/attachment/content/20362" alt="shot.png"`,
    ` data-media-services-id="${IMAGE_MEDIA}" /></span></p>`,
  ].join("");
  const attachments = [
    { id: "20361", filename: "Simulation.xlsx" },
    { id: "20362", filename: "shot.png" },
  ];
  const group = (...ids: string[]): AdfNode => ({
    type: "mediaGroup",
    content: ids.map((id) => ({
      type: "media",
      attrs: { type: "file", id, collection: "" },
    })),
  });
  const options = () => ({
    attachments,
    mediaToAttachment: mediaMapFromRendered(RENDERED),
    issueId: ISSUE,
    jiraCommentUrl: COMMENT_URL,
  });

  it("maps media ids to attachment ids from the rendered HTML", () => {
    expect(mediaMapFromRendered(RENDERED)).toEqual(
      new Map([
        [FILE_MEDIA, "20361"],
        [IMAGE_MEDIA, "20362"],
      ])
    );
    expect(mediaMapFromRendered("")).toEqual(new Map());
  });

  it("renders a resolved file as an attachment chip link", () => {
    expect(adfToMarkdown(doc(group(FILE_MEDIA)), options())).toBe(
      `[📎 Simulation.xlsx](/api/issues/jira-attachments/20361/content?issue=${ISSUE})`
    );
  });

  it("renders a resolved image inline", () => {
    expect(adfToMarkdown(doc(group(IMAGE_MEDIA)), options())).toBe(
      `![shot.png](/api/issues/jira-attachments/20362/content?issue=${ISSUE}&inline=1)`
    );
  });

  it("renders mediaInline inside a paragraph as an inline chip", () => {
    const paragraph: AdfNode = {
      type: "paragraph",
      content: [
        text("see "),
        { type: "mediaInline", attrs: { type: "file", id: FILE_MEDIA } },
        text(" please"),
      ],
    };
    expect(adfToMarkdown(doc(paragraph), options())).toBe(
      `see [📎 Simulation.xlsx](/api/issues/jira-attachments/20361/content?issue=${ISSUE}) please`
    );
  });

  it("links an unresolved media to the comment in Jira", () => {
    expect(adfToMarkdown(doc(group("cccc-unknown")), options())).toBe(
      `_[attachment in Jira](${COMMENT_URL})_`
    );
    const inline: AdfNode = {
      type: "paragraph",
      content: [{ type: "mediaInline", attrs: { id: "cccc-unknown" } }],
    };
    expect(adfToMarkdown(doc(inline), options())).toBe(
      `_[attachment in Jira](${COMMENT_URL})_`
    );
  });

  it("ignores a mapped attachment id the issue no longer lists", () => {
    expect(
      adfToMarkdown(doc(group(FILE_MEDIA)), {
        ...options(),
        attachments: [],
      })
    ).toBe(`_[attachment in Jira](${COMMENT_URL})_`);
  });

  it("still falls back to the alt filename", () => {
    const node: AdfNode = {
      type: "mediaSingle",
      content: [
        { type: "media", attrs: { id: "dddd-unmapped", alt: "shot.png" } },
      ],
    };
    expect(adfToMarkdown(doc(node), options())).toBe(
      `![shot.png](/api/issues/jira-attachments/20362/content?issue=${ISSUE}&inline=1)`
    );
  });

  it("pushes an attachment chip back as a plain marker", () => {
    const result = markdownToAdf(
      `see [📎 Simulation.xlsx](/api/issues/jira-attachments/20361/content?issue=${ISSUE}) here`
    );
    expect(result.content?.[0]?.content).toEqual([
      { type: "text", text: "see " },
      { type: "text", text: "[attachment: Simulation.xlsx]" },
      { type: "text", text: " here" },
    ]);
  });
});
