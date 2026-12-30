// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { isPageShortcutTarget } from "@/lib/page-shortcut";

describe("isPageShortcutTarget", () => {
  it("leaves the page alone from the Assistant docked beside it", () => {
    document.body.innerHTML =
      '<main><button id="row"></button></main><aside id="assistant-panel"><button id="chat"></button></aside>';
    expect(isPageShortcutTarget(document.getElementById("row"))).toBe(true);
    expect(isPageShortcutTarget(document.getElementById("chat"))).toBe(false);
  });
});
