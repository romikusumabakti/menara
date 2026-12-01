import { describe, expect, it } from "vitest";
import { acceptsCard, dropStatus } from "@/components/issues-board";

describe("dropStatus", () => {
  it("returns the target status", () => {
    expect(dropStatus("open", "in_progress")).toBe("in_progress");
    expect(dropStatus("closed", "open")).toBe("open");
  });

  it("ignores a drop on the same status", () => {
    expect(dropStatus("open", "open")).toBeNull();
  });

  it("ignores a drop outside every column", () => {
    expect(dropStatus("open", undefined)).toBeNull();
  });
});

describe("acceptsCard", () => {
  it("takes a card from its own lane", () => {
    expect(
      acceptsCard({ type: "issue-card", lane: "Alice" }, { lane: "Alice" })
    ).toBe(true);
  });

  it("rejects a card from another lane", () => {
    expect(
      acceptsCard({ type: "issue-card", lane: "Alice" }, { lane: "Bob" })
    ).toBe(false);
  });

  it("rejects anything that is not a card", () => {
    expect(acceptsCard({ type: "file" }, { lane: "" })).toBe(false);
  });
});
