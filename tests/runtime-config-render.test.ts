import { describe, expect, it } from "vitest";
import { renderRuntimeConfig } from "@/lib/runtime-config/render";

describe("renderRuntimeConfig", () => {
  it("sorts keys and ends with a newline", () => {
    expect(renderRuntimeConfig({ B: "2", A: "1" })).toBe(
      'window.__APP_CONFIG__ = {"A":"1","B":"2"};\n'
    );
  });

  it("renders an empty object", () => {
    expect(renderRuntimeConfig({})).toBe("window.__APP_CONFIG__ = {};\n");
  });

  it("evaluates back to the same values", () => {
    const values = {
      a: 'a"b',
      b: "</script>",
      c: "back\\slash",
      d: "Dana Pensiun – é",
      e: "x y",
      f: "line\u2028sep\u2029para",
    };
    const out = renderRuntimeConfig(values);
    const win = new Function("window", `${out} return window.__APP_CONFIG__;`)(
      {}
    );
    expect(win).toEqual(values);
    expect(out).not.toContain("</script>");
    expect(out).not.toContain("\u2028");
    expect(out).not.toContain("\u2029");
  });
});
