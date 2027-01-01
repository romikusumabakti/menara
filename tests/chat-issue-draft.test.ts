import { describe, expect, it } from "vitest";
import { issueInputSchema } from "@/lib/validation";
import { escapeText, issueDraft } from "@/web/components/chat/issue-draft";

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

  it("is quick for a text made to be slow", () => {
    const started = performance.now();
    for (const text of ["[", "*a", "`", "_a ", "<https://", "\\"]) {
      draft(text.repeat(20_000 / text.length));
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

it("escapes a plain text so that it reads the same", () => {
  const text = "Deploy failed: *Dev_1* · [a]<b> & c\\d · v1.2_3~rc#4|`x`";
  expect(draft(escapeText(text)).title).toBe(text);
});
