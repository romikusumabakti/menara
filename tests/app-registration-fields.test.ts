import { describe, expect, it } from "vitest";
import {
  defaultSpec,
  specDraftOf,
  toSpec,
} from "../components/app-registration-fields";
import { buildSpecSchema } from "../lib/ci/build-spec";

describe("the build spec draft", () => {
  it("starts on main", () => {
    expect(defaultSpec("api").branches).toEqual(["main"]);
  });

  it("round-trips branches as a list", () => {
    const spec = buildSpecSchema.parse({
      ...toSpec(defaultSpec("api")),
      branches: ["main", "development"],
    });
    const draft = specDraftOf(spec);
    expect(draft.branches).toEqual(["main", "development"]);
    // A copy: editing the draft never touches the stored spec.
    expect(draft.branches).not.toBe(spec.branches);
    expect(toSpec(draft).branches).toEqual(["main", "development"]);
  });

  it("trims and de-duplicates the branches", () => {
    const draft = {
      ...defaultSpec("api"),
      branches: [" main ", "main", "development"],
    };
    expect(toSpec(draft).branches).toEqual(["main", "development"]);
  });

  it("reports a branches issue when none is picked", () => {
    const parsed = buildSpecSchema.safeParse(
      toSpec({ ...defaultSpec("api"), branches: [] })
    );
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.some((i) => i.path[0] === "branches")).toBe(
      true
    );
  });
});
