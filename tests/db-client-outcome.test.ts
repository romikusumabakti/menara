import { describe, expect, it } from "vitest";
import { toRunOutcome } from "@/lib/db-client/outcome";

describe("toRunOutcome", () => {
  it("passes ok and error through", () => {
    expect(toRunOutcome("ok")).toBe("ok");
    expect(toRunOutcome("error")).toBe("error");
  });

  it("returns canceled for both spellings", () => {
    expect(toRunOutcome("canceled")).toBe("canceled");
    // Rows written before the American spelling, or by a rolled-back build.
    expect(toRunOutcome("cancelled")).toBe("canceled");
  });
});
