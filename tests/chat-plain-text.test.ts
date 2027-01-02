import { describe, expect, it } from "vitest";
import { plainText, shorten, withoutBidi } from "@/lib/chat/plain-text";
import { mentionLink } from "@/lib/mentions";

// What a push shows of a message.

const ID = "0197f3a0-1b2c-7def-8000-0123456789ab";

describe("plainText", () => {
  it.each([
    ["**Bold**, _soft_, ~~gone~~ and `code_1`", "Bold, soft, gone and code_1"],
    [`${mentionLink(ID, "Ana [QA]")} look`, "@Ana [QA] look"],
    ["see [the docs](https://example.com/a) now", "see the docs now"],
    ["# Title\n\nfirst\nsecond\n\n> quoted", "Title first second quoted"],
    ["- a\n- b\n  1. c\n\n- [x] d", "a b c d"],
    ["```ts\nconst a = 1;\n```\nafter", "const a = 1; after"],
    ["| a | b |\n| --- | --- |\n| 1 | 2 |", "a b 1 2"],
    ["1 < 2 &amp; snake_case_name", "1 < 2 & snake_case_name"],
    ["lone ** star and [half](", "lone ** star and [half]("],
    [
      "a <b title='x'>z</b><!-- no --> `<i>c</i>` \\<u> x < y >",
      "a z <i>c</i> <u> x < y >",
    ],
    ["```\n<p>\n```\n<hr>", "<p>"],
    [">".repeat(300), ">".repeat(300)],
    [`${"- ".repeat(300)}a\nb`, `${"- ".repeat(300)}a b`],
    ["مرحبا **بكم** 你好 🎉", "مرحبا بكم 你好 🎉"],
  ])("%j", (markdown, text) => {
    expect(plainText(markdown)).toBe(text);
  });
});

describe("shorten", () => {
  it("leaves what fits", () => {
    expect(shorten("a".repeat(20), 20)).toBe("a".repeat(20));
  });

  it("cuts between letters, never inside one", () => {
    expect(shorten("👩‍👩‍👧".repeat(30), 20)).toBe(`${"👩‍👩‍👧".repeat(5)}…`);
    expect(shorten("word ".repeat(10), 11)).toBe("word word…");
  });

  it("stays short whatever it is given", () => {
    const stacked = `e${"\u0301".repeat(5_000)}`;
    expect(shorten(stacked, 20).length).toBeLessThanOrEqual(41);
    expect(shorten("x".repeat(20_000), 200)).toHaveLength(200);
  });
});

describe("the characters that mark a tag", () => {
  it.each([
    ["as they are", "a \u0001b\u0002 c <b>d</b> \u0001e"],
    ["as entities", "a &#1;b&#2; c <b>d</b> &#x1;e"],
    ["in code", "a `\u0001b\u0002` c `d` \u0001e"],
  ])("hide nothing when they are in the text: %s", (_, text) => {
    expect(plainText(text)).toBe("a b c d e");
  });
});

describe("withoutBidi", () => {
  it("removes what turns the direction around, and no joiner", () => {
    const controls =
      "\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069";
    expect(withoutBidi(`a${controls}b`)).toBe("ab");
    // Persian and Hindi words need these, and so do emoji.
    for (const text of [
      "\u0645\u06CC\u200C\u062E",
      "\u0915\u094D\u200D\u0937",
      "👩‍👩‍👧",
    ]) {
      expect(withoutBidi(text)).toBe(text);
    }
  });

  it("is part of plain text, entities included", () => {
    expect(plainText("a\u202Eb &#8238;c &#x2067;d")).toBe("ab c d");
    expect(plainText("&#8238;")).toBe("");
  });
});
