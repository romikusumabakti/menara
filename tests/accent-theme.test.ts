import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACCENT_STEPS, type TintedAccent } from "@/lib/accent-palette";
import { ACCENTS } from "@/lib/accents";
import { contrastRatio } from "@/lib/contrast";

// Every accent must keep text readable (WCAG AA 4.5:1) and its focus ring
// visible against the page (WCAG 1.4.11, 3:1) in both modes. Reads the real
// web/styles.css and resolves var(--color-*) from the installed Tailwind
// palette, so the numbers are the ones a browser renders.

const css = readFileSync(
  join(import.meta.dirname, "../web/styles.css"),
  "utf8"
);
const theme = readFileSync(
  join(import.meta.dirname, "../node_modules/tailwindcss/theme.css"),
  "utf8"
);

function block(selector: string): Record<string, string> | undefined {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  const body = match?.[1];
  if (body === undefined) return undefined;
  const tokens: Record<string, string> = {};
  for (const [, name = "", value = ""] of body.matchAll(
    /--([\w-]+):\s*([^;]+);/g
  )) {
    tokens[name] = value.trim();
  }
  return tokens;
}

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what} not found`);
  return value;
}

const ROOT = must(block(":root"), ":root block");
const DARK = must(block(".dark"), ".dark block");
const ROLE_LIGHT = must(
  block('[data-accent]:not([data-accent="neutral"]):not(.dark)'),
  "light role block"
);
const ROLE_DARK = must(
  block('.dark[data-accent]:not([data-accent="neutral"])'),
  "dark role block"
);

/** Resolve var() chains against the scopes, then the Tailwind palette. */
function resolve(value: string, scopes: Record<string, string>[]): string {
  const ref = value.match(/^var\(--([\w-]+)\)$/);
  if (!ref?.[1]) return value;
  const name = ref[1];
  for (const scope of scopes) {
    if (scope[name] !== undefined) return resolve(scope[name], scopes);
  }
  const tw = theme.match(new RegExp(`--${name}: (oklch\\([^)]+\\));`));
  return must(tw?.[1], `--${name}`);
}

const TINTED = ACCENTS.filter((a) => a !== "neutral") as TintedAccent[];

describe("accent themes", () => {
  it("bind every colored accent and leave neutral stock", () => {
    for (const accent of TINTED) {
      expect(block(`[data-accent="${accent}"]`)).toBeDefined();
    }
    expect(block('[data-accent="neutral"]')).toBeUndefined();
  });

  it("reset a nested neutral subtree to the stock tokens", () => {
    // The Branding preview nests data-accent="neutral" under a colored <html>.
    const light = must(
      block('[data-accent="neutral"]:not(.dark)'),
      "light neutral reset"
    );
    const dark = must(
      block('.dark[data-accent="neutral"]'),
      "dark neutral reset"
    );
    for (const [reset, stock] of [
      [light, ROOT],
      [dark, { ...ROOT, ...DARK }],
    ] as const) {
      // Every token a colored accent overrides comes back.
      expect(Object.keys(reset).sort()).toEqual(Object.keys(ROLE_LIGHT).sort());
      for (const [name, value] of Object.entries(reset)) {
        expect(value, name).toBe(stock[name]);
      }
    }
  });

  it("bind the ring steps lib/accent-palette.ts names", () => {
    for (const accent of TINTED) {
      const binding = must(block(`[data-accent="${accent}"]`), accent);
      const steps = ACCENT_STEPS[accent];
      expect(binding["tint-ring-light"]).toBe(
        `var(--color-${accent}-${steps.ringLight})`
      );
      expect(binding["tint-ring-dark"]).toBe(
        `var(--color-${accent}-${steps.ringDark})`
      );
    }
  });

  it("bind every --tint-* to the accent's own palette", () => {
    for (const accent of TINTED) {
      const binding = must(block(`[data-accent="${accent}"]`), accent);
      const tints = Object.entries(binding).filter(([n]) =>
        n.startsWith("tint-")
      );
      expect(tints.length).toBeGreaterThan(0);
      for (const [name, value] of tints) {
        expect({
          accent,
          name,
          own: value.startsWith(`var(--color-${accent}-`),
        }).toEqual({ accent, name, own: true });
      }
    }
  });

  it("point the logo at the logo steps", () => {
    for (const accent of TINTED) {
      const binding = must(block(`[data-accent="${accent}"]`), accent);
      const steps = ACCENT_STEPS[accent];
      // The role blocks name a fixed tint; it must be the step the favicon uses.
      expect(ROLE_LIGHT.logo).toBe("var(--tint-900)");
      expect(binding["tint-900"]).toBe(
        `var(--color-${accent}-${steps.logoLight})`
      );
      expect(ROLE_DARK.logo).toBe("var(--tint-300)");
      expect(binding["tint-300"]).toBe(
        `var(--color-${accent}-${steps.logoDark})`
      );
    }
  });

  for (const accent of TINTED) {
    for (const mode of ["light", "dark"] as const) {
      it(`${accent} (${mode}) keeps text at AA and the ring at 3:1`, () => {
        const binding = must(block(`[data-accent="${accent}"]`), accent);
        const scopes =
          mode === "light"
            ? [ROLE_LIGHT, binding, ROOT]
            : [ROLE_DARK, binding, DARK, ROOT];
        const token = (name: string) => resolve(`var(--${name})`, scopes);
        const results = {
          "primary-foreground on primary": contrastRatio(
            token("primary-foreground"),
            token("primary")
          ),
          // --sidebar-accent is translucent now; it composites over the sidebar
          // to this tint step (e2e/sidebar-motif.spec.ts checks that and the
          // contrast on the composite in a browser).
          "sidebar-accent-foreground on the tint the pill composites to":
            contrastRatio(
              token("sidebar-accent-foreground"),
              token(mode === "light" ? "tint-100" : "tint-950")
            ),
        };
        for (const [pair, ratio] of Object.entries(results)) {
          expect({ pair, ok: ratio >= 4.5 }).toEqual({ pair, ok: true });
        }
        const ring = contrastRatio(token("ring"), token("background"));
        expect({ ring: ring >= 3 }).toEqual({ ring: true });
      });
    }
  }
});
