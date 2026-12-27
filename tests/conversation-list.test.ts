import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  new URL("../web/components/assistant/conversation-list.tsx", import.meta.url),
  "utf8"
);

// The conversation row button's class string (its first classes are flex h-8 w-full).
function rowButtonClasses(): string[] {
  const classes = source.match(/"(flex h-8 w-full[^"]*)"/)?.[1];
  if (!classes) throw new Error("conversation row button class not found");
  return classes.split(/\s+/);
}

describe("assistant conversation list row", () => {
  it("reserves the menu space only when the menu shows", () => {
    const classes = rowButtonClasses();

    // A bare pe-9 would reserve the ⋯ trigger's space on every row.
    expect(classes).not.toContain("pe-9");
    expect(classes).toContain("px-2");

    const reserved = classes.filter((cls) => cls.endsWith("pe-9"));
    const variants = reserved.map((cls) => cls.slice(0, -"pe-9".length));
    expect(variants.sort()).toEqual(
      [
        "group-focus-within:",
        "group-has-data-popup-open:",
        "group-hover:",
        "pointer-coarse:",
      ].sort()
    );
  });
});
