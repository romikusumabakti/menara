import { describe, expect, it } from "vitest";
import {
  REDACTED_LINE,
  redactSecretLines,
} from "@/lib/assistant/secret-filter";
import { applyTextEdits } from "@/lib/knowledge/text-edits";

describe("applyTextEdits", () => {
  it("applies a single edit", () => {
    expect(
      applyTextEdits("hello world", [{ oldText: "world", newText: "there" }])
    ).toEqual({ ok: true, content: "hello there" });
  });

  it("applies edits in order to the running text", () => {
    expect(
      applyTextEdits("a b", [
        { oldText: "a", newText: "x" },
        { oldText: "x b", newText: "done" },
      ])
    ).toEqual({ ok: true, content: "done" });
  });

  it("refuses text that is not there, naming the edit", () => {
    expect(
      applyTextEdits("a b", [
        { oldText: "a", newText: "c" },
        { oldText: "zzz", newText: "q" },
      ])
    ).toEqual({ ok: false, code: "editNoMatch", index: 1 });
  });

  it("refuses text that occurs twice", () => {
    expect(applyTextEdits("ab ab", [{ oldText: "ab", newText: "c" }])).toEqual({
      ok: false,
      code: "editAmbiguous",
      index: 0,
    });
  });

  it("refuses an empty oldText", () => {
    expect(applyTextEdits("abc", [{ oldText: "", newText: "x" }])).toEqual({
      ok: false,
      code: "editEmpty",
      index: 0,
    });
  });

  it("counts a match that a later edit created as the running text", () => {
    expect(
      applyTextEdits("a", [
        { oldText: "a", newText: "a a" },
        { oldText: "a a", newText: "z" },
      ])
    ).toEqual({ ok: true, content: "z" });
  });

  it("allows newText that contains oldText, matching once", () => {
    expect(
      applyTextEdits("one cat", [{ oldText: "cat", newText: "cat and cat" }])
    ).toEqual({ ok: true, content: "one cat and cat" });
  });

  it("treats replacement text literally, not as a pattern", () => {
    expect(
      applyTextEdits("price: x", [{ oldText: "x", newText: "$& $1 $$" }])
    ).toEqual({ ok: true, content: "price: $& $1 $$" });
  });

  it("never matches a quote that spans a redacted line", () => {
    const stored =
      "# Deploy\n\nUse the bot token:\nghp_abcdefghijklmnopqrstuvwxyz0123456789AB\nThen run it.";
    const view = redactSecretLines(stored);
    expect(view.redacted).toBe(1);
    // What an agent copies from read_knowledge: a span across the redacted line.
    const start = view.text.indexOf("Use the bot token:");
    const end = view.text.indexOf("Then run it.") + "Then run it.".length;
    const oldText = view.text.slice(start, end);
    expect(oldText).toContain(REDACTED_LINE);
    expect(
      applyTextEdits(stored, [{ oldText, newText: "Rewritten." }])
    ).toEqual({ ok: false, code: "editNoMatch", index: 0 });
    // A quote that avoids the redacted line leaves the secret line untouched.
    const ok = applyTextEdits(stored, [
      { oldText: "Then run it.", newText: "Done." },
    ]);
    expect(ok.ok && ok.content).toContain("ghp_abcdefghijklmnopqrstuvwxyz");
  });
});
