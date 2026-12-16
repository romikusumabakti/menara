import { describe, expect, it } from "vitest";
import { isSingleEmoji } from "@/lib/emoji";

// A reaction is exactly one emoji: one grapheme cluster that is pictographic,
// a flag (two regional indicators) or a keycap.
describe("isSingleEmoji", () => {
  it.each(["👍", "🎉", "❤️", "👍🏽", "👨‍👩‍👧", "🏳️‍🌈", "🇮🇩", "1️⃣", "#️⃣"])(
    "accepts %s",
    (emoji) => {
      expect(isSingleEmoji(emoji)).toBe(true);
    }
  );

  it.each(["", " ", "a", "abc", "1", "#", "👍👍", "👍 ", " 👍", "👍a", "🇮"])(
    "refuses %j",
    (value) => {
      expect(isSingleEmoji(value)).toBe(false);
    }
  );

  it("refuses an overlong value", () => {
    expect(isSingleEmoji(`👍${"‍👍".repeat(40)}`)).toBe(false);
  });
});
