import { describe, expect, it } from "vitest";
import { dropStatus } from "@/components/issues-board";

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
