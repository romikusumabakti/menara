import { describe, expect, it } from "vitest";
import { toggledReactions } from "@/web/routes/$locale/_app/-components/project/comment-reactions";

// The optimistic reactions the issue page draws before the server answers:
// the same shape the server returns after the add or the removal.
const thumbs = { emoji: "👍", count: 1, mine: false, names: ["Bo"] };

describe("toggledReactions", () => {
  it("adds a new emoji at the end, pressed, named after the viewer", () => {
    expect(toggledReactions([thumbs], "🎉", true, "Ada")).toEqual([
      thumbs,
      { emoji: "🎉", count: 1, mine: true, names: ["Ada"] },
    ]);
  });

  it("joins an existing emoji, once", () => {
    const joined = toggledReactions([thumbs], "👍", true, "Ada");
    expect(joined).toEqual([
      { emoji: "👍", count: 2, mine: true, names: ["Bo", "Ada"] },
    ]);
    expect(toggledReactions(joined, "👍", true, "Ada")).toEqual(joined);
  });

  it("takes the viewer's reaction back, dropping an emoji nobody else gave", () => {
    const joined = toggledReactions([thumbs], "👍", true, "Ada");
    expect(toggledReactions(joined, "👍", false, "Ada")).toEqual([thumbs]);
    const own = [{ emoji: "🎉", count: 1, mine: true, names: ["Ada"] }];
    expect(toggledReactions(own, "🎉", false, "Ada")).toEqual([]);
  });

  it("leaves someone else's reaction alone", () => {
    expect(toggledReactions([thumbs], "👍", false, "Ada")).toEqual([thumbs]);
  });
});
