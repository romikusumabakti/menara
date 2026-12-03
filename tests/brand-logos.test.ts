import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BEACON_COLOR,
  LOGO_COLORS,
  logoShapes,
  renderAppIcon,
  renderBrandIcon,
} from "@/lib/brand-logos";

describe("built-in Menara mark", () => {
  it("draws two slabs and a beacon", () => {
    const { slabs, beacon } = logoShapes();
    expect(slabs).toHaveLength(2);
    expect(beacon).toMatch(/^M.*A.*Z$/);
  });

  it("keeps the beacon amber in every favicon accent", () => {
    for (const accent of ["neutral", "blue", "yellow"] as const) {
      expect(renderBrandIcon(accent)).toContain(`fill="${BEACON_COLOR}"`);
    }
  });

  it("renders one scheme's fixed colours without a media query", () => {
    const dark = renderBrandIcon("blue", "dark");
    expect(dark).not.toContain("@media");
    expect(dark).toContain("oklch(80.9% 0.105 251.813)"); // blue-300
    expect(dark).toContain(`fill="${BEACON_COLOR}"`);
    const light = renderBrandIcon("blue", "light");
    expect(light).not.toContain("@media");
    expect(light).toContain("oklch(37.9% 0.146 265.522)"); // blue-900
    expect(renderBrandIcon("neutral", "dark")).toContain(
      LOGO_COLORS["neutral-50"]
    );
  });

  it("uses Tailwind's own colour values", () => {
    const theme = readFileSync(
      join(import.meta.dirname, "../node_modules/tailwindcss/theme.css"),
      "utf8"
    );
    for (const [name, value] of Object.entries(LOGO_COLORS)) {
      expect(theme).toContain(`--color-${name}: ${value};`);
    }
  });

  it("matches docs/images/menara-icon.svg", () => {
    const file = readFileSync(
      join(import.meta.dirname, "../docs/images/menara-icon.svg"),
      "utf8"
    );
    // Regenerate: bun -e 'import { renderAppIcon } from "./lib/brand-logos.ts"; await Bun.write("docs/images/menara-icon.svg", renderAppIcon());'
    expect(file).toBe(renderAppIcon());
  });
});
