import { describe, expect, it } from "vitest";
import { isTooNested } from "@/lib/chat/nesting";

// Lists and quotes so deep that a browser would hang on them.

describe("a text is too nested", () => {
  it.each([
    "- ".repeat(300),
    `${"- ".repeat(7)}a\n`.repeat(1_000),
    "1. ".repeat(300),
    `${">".repeat(300)} a`,
    `${"-\t".repeat(300)}a`,
    `a\n\n${"> * ".repeat(300)}`,
    `${"- ".repeat(25)}a\n`.repeat(390),
    Array.from({ length: 139 }, (_, i) => `${"  ".repeat(i)}- a`).join("\n"),
  ])("as in %#", (text) => {
    expect(isTooNested(text)).toBe(true);
  });

  it.each([
    "- a b c d e f g h i\n".repeat(1_000),
    Array.from(
      { length: 400 },
      (_, i) => `${"  ".repeat(i % 8)}- step ${i}`
    ).join("\n"),
    "> > > quoted\n".repeat(400),
    "-".repeat(20_000),
    "- - - - -",
    `a${" ".repeat(10_000)}- b`,
    `${" ".repeat(10_000)}b`,
  ])("but not in %#", (text) => {
    expect(isTooNested(text)).toBe(false);
  });
});
