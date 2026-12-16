import { describe, expect, it } from "vitest";
import { isSingleEmoji, normalizeEmoji } from "@/lib/emoji";

// A reaction is exactly one RGI emoji, stored in one form per emoji: a
// trailing presentation selector is dropped, then the bare form is kept if
// it is RGI, else the emoji-presentation form.
describe("normalizeEmoji", () => {
  it.each([
    ["👍", "👍"],
    ["🎉", "🎉"],
    ["👍🏽", "👍🏽"],
    ["👨\u200d👩\u200d👧", "👨\u200d👩\u200d👧"],
    ["🏳\uFE0F\u200d🌈", "🏳\uFE0F\u200d🌈"],
    ["🇮🇩", "🇮🇩"],
    // A tag flag (Scotland).
    ["🏴󠁧󠁢󠁳󠁣󠁴󠁿", "🏴󠁧󠁢󠁳󠁣󠁴󠁿"],
    ["1\uFE0F\u20e3", "1\uFE0F\u20e3"],
    ["#\uFE0F\u20e3", "#\uFE0F\u20e3"],
    ["❤\uFE0F", "❤\uFE0F"],
  ])("accepts %s as %s", (value, stored) => {
    expect(normalizeEmoji(value)).toBe(stored);
  });

  it.each([
    // Emoji presentation selector on an emoji that needs none.
    ["👍\uFE0F", "👍"],
    // Text presentation selector.
    ["👍\uFE0E", "👍"],
    // A text-default pictograph takes the emoji form.
    ["❤", "❤\uFE0F"],
    ["❤\uFE0E", "❤\uFE0F"],
    ["©", "©\uFE0F"],
  ])("stores %j as %s, one pill per emoji", (value, stored) => {
    expect(normalizeEmoji(value)).toBe(stored);
  });

  it.each([
    "",
    " ",
    "a",
    "abc",
    "1",
    "#",
    "👍👍",
    "👍 ",
    " 👍",
    "👍a",
    "🇮",
    // A ZWJ glued between two emoji renders as two.
    "👍\u200d👍",
    // Stacked combining marks.
    "👍\u0301\u0301\u0301\u0301",
    // A keycap without the emoji selector is not RGI.
    "1\u20e3",
  ])("refuses %j", (value) => {
    expect(normalizeEmoji(value)).toBeNull();
    expect(isSingleEmoji(value)).toBe(false);
  });

  it("refuses an overlong value", () => {
    expect(normalizeEmoji(`👍${"\u200d👍".repeat(40)}`)).toBeNull();
  });
});
