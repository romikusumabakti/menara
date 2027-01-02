import { describe, expect, it } from "vitest";
import { isTooNested } from "@/lib/markdown-nesting";

// Lists, quotes and footnotes so deep that a browser would hang on them, or
// give up.

const stairs = (levels: number, marks: string) =>
  Array.from(
    { length: levels },
    (_, i) => `${" ".repeat(i * marks.length)}${marks}a`
  ).join("\n");

describe("a text is too nested", () => {
  it.each([
    ["a list", `${"- ".repeat(300)}a`],
    ["a numbered list", "1. ".repeat(300)],
    ["a quote", `${">".repeat(300)} a`],
    ["a list with tabs", `${"-\t".repeat(300)}a`],
    ["a list in quotes", `a\n\n${"> * ".repeat(300)}`],
    ["a footnote", `b[^a]\n\n[^a]: ${"- ".repeat(1_000)}a`],
    ["a footnote in a quote", `> b[^a]\n\n> [^a]: ${"- ".repeat(1_000)}a`],
    ["a footnote right before it", `b[^a]\n\n[^a]:${"- ".repeat(1_000)}a`],
    ["what grows by a level a line", stairs(100, "- ")],
    ["what grows by many a line", stairs(20, "- ".repeat(20))],
    ["the same in a quote", stairs(20, "- ".repeat(20)).replace(/^/gm, "> ")],
    ["a lone carriage return before it", `x\r${"- ".repeat(300)}a`],
    ["Windows line ends before it", `x\r\n${"- ".repeat(300)}a`],
    [
      "a code block between carriage returns before it",
      `\`\`\`\ra\r\`\`\`\r${"- ".repeat(300)}a`,
    ],
    ["many lines of it", `${"- ".repeat(25)}a\n`.repeat(390)],
    ...[
      "> ```",
      "> ```\n>a\n> ```",
      ">    ```\n> ```",
      "- ```",
      "1. ```",
      "- a\n  ```",
      "    ```",
      "a\n    ```",
      "```\n    ```\n```",
      "```\n> ```\n```",
      "> ```\n> > ```\n> ```",
      "- ```\n      ```\n  ```",
    ].map((start) => [
      `what follows ${JSON.stringify(start)}`,
      `${start}\n${"- ".repeat(300)}a`,
    ]),
    [
      "what is in a quote below a list's code",
      `- \`\`\`\n> ${"- ".repeat(300)}a`,
    ],
    [
      "what is in a quote below that of a list",
      `- > \`\`\`\n> ${"- ".repeat(300)}a`,
    ],
    ["what is below a code block", `\`\`\`\na\n\`\`\`\n${"> ".repeat(300)}a`],
  ])("with %s", (_, text) => {
    expect(isTooNested(text)).toBe(true);
  });

  it.each([
    ["a long list", "- a b c d e f g h i\n".repeat(1_000)],
    [
      "a list of eight levels",
      Array.from(
        { length: 400 },
        (_, i) => `${"  ".repeat(i % 8)}- step ${i}`
      ).join("\n"),
    ],
    ["a mail quoted four deep", "> > > > quoted\n".repeat(700)],
    ["dashes", "-".repeat(20_000)],
    ["a rule", "- ".repeat(51)],
    ["a rule of stars in a quote", `> ${"* ".repeat(51)}`],
    ["space before a list", `${" ".repeat(100)}- b`],
    ["space before a word", `${" ".repeat(10_000)}b`],
    ["space after a word", `a${" ".repeat(10_000)}- b`],
    ["footnotes", "[^1]: See there.\n".repeat(1_000)],
    ["Python prompts", `\`\`\`py\n${">>> a\n".repeat(401)}\`\`\``],
    [
      "merge conflicts",
      `~~~\n${"<<<<<<< a\n=======\n>>>>>>> b\n".repeat(134)}~~~`,
    ],
    ["YAML", `- As in:\n  \`\`\`yaml\n${"  - - 1\n".repeat(900)}  \`\`\``],
    [
      "Python prompts between Windows line ends",
      `\`\`\`py\r\n${">>> a\r\n".repeat(1_100)}\`\`\`\r\nb`,
    ],
    [
      "such code in a list in a quote",
      `> 1. As in:\n>\n>    \`\`\`\n${">    - - - 1\n".repeat(1_600)}>    \`\`\``,
    ],
    [
      "code in a quote without a space",
      `> \`\`\`\n${">- - - 1\n".repeat(1_600)}`,
    ],
    [
      "such code right after a bullet",
      `- \`\`\`\n${"  - - - 1\n".repeat(1_600)}`,
    ],
    ["a diff", `\`\`\`diff\n${"- - a\n+ - b\n".repeat(401)}\`\`\``],
  ])("but not with %s", (_, text) => {
    expect(isTooNested(text)).toBe(false);
  });
});

it.each([
  [
    "a code block in more quotes than the next line",
    `${"> ".repeat(30)}\`\`\`\n${"> ".repeat(29)}x\n`.repeat(10),
  ],
  [
    "a long line of backticks that opens no code block",
    `${"`".repeat(50_000)}${"x".repeat(50_000)}\``,
  ],
])("takes no time for %s", (_, text) => {
  const start = performance.now();
  expect(isTooNested(text)).toBe(false);
  expect(performance.now() - start).toBeLessThan(500);
});
