import { expect, type Page, test } from "@playwright/test";
import { ACCENTS } from "../lib/accents";
import { AUTH_FILE } from "./support";

// Set SIDEBAR_SHOTS_DIR to also save the sidebar screenshots.
const SHOTS = process.env.SIDEBAR_SHOTS_DIR;

test.use({ storageState: AUTH_FILE });

// The sidebar's hover and active pills must let the motif watermark show
// through (translucent) while looking, over the plain sidebar, like the opaque
// tokens they replaced.

type Theme = "light" | "dark";

// The opaque pill colors before the change: the neutral tokens, and the accent
// roles' tint steps (--tint-100 light, --tint-950 dark; still defined).
const OLD_NEUTRAL = {
  light: { hover: "oklch(0.97 0 0)", active: "oklch(0.97 0 0)" },
  dark: { hover: "oklch(0.269 0 0)", active: "oklch(0.269 0 0)" },
} as const;
const OLD_TINT_VAR = { light: "--tint-100", dark: "--tint-950" } as const;

const MAX_DELTA_E = 2;
// The sweep over every accent: a dark chromatic pill cannot be both translucent
// and inside sRGB at ΔE 2 for the most saturated hues (worst: 3.5).
const MAX_DELTA_E_SWEEP = 4;
const MIN_CONTRAST = 4.5;

async function saveProfile(
  page: Page,
  route: "set-motif" | "set-accent-color",
  input: string
) {
  const res = await page.request.post(`/api/profile/${route}`, {
    data: { input },
    headers: { Origin: new URL(page.url() || "http://localhost").origin },
  });
  expect(res.ok()).toBe(true);
}

async function open(page: Page, theme: Theme) {
  await page.addInitScript((t) => localStorage.setItem("theme", t), theme);
  await page.goto("/en");
  await expect(page.locator("[data-slot=sidebar-content]")).toBeVisible();
  await expect(page.locator("html")).toHaveClass(
    theme === "dark" ? /dark/ : /^(?!.*dark)/
  );
}

type Probe = {
  alpha: number;
  composite: [number, number, number];
  old: [number, number, number];
  deltaE: number;
  contrast: number;
};

/**
 * Measure one pill in the page: its computed alpha, its color composited over
 * the sidebar background, the old opaque color, ΔE between them and the
 * text-vs-composite contrast. Compositing and color parsing go through a 2D
 * canvas, so every CSS color syntax the browser computed is understood.
 */
function measure(
  page: Page,
  selector: string,
  old: { css?: string; tintVar?: string }
): Promise<Probe> {
  return page.evaluate(
    ({ selector, old }) => {
      const el = document.querySelector(selector) as HTMLElement;
      const style = getComputedStyle(el);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d", {
        willReadFrequently: true,
      }) as CanvasRenderingContext2D;
      const paint = (css: string) => {
        ctx.fillStyle = css;
        ctx.fillRect(0, 0, 1, 1);
      };
      const read = (): [number, number, number] => {
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0];
      };

      // Alpha of a CSS color: draw it over black and over white; the two
      // reads differ by (1 - alpha) * 255.
      const alphaOf = (css: string) => {
        paint("#000");
        paint(css);
        const overBlack = read();
        paint("#fff");
        paint(css);
        const overWhite = read();
        return 1 - (overWhite[0] - overBlack[0]) / 255;
      };

      // The opaque color the pill sits on: the nearest ancestor background.
      let under: Element | null = el.parentElement;
      while (under && alphaOf(getComputedStyle(under).backgroundColor) < 0.99) {
        under = under.parentElement;
      }
      const base = getComputedStyle(under ?? document.body).backgroundColor;
      const alpha = alphaOf(style.backgroundColor);

      paint(base);
      paint(style.backgroundColor);
      const composite = read();

      let oldCss = old.css;
      if (old.tintVar) {
        oldCss = getComputedStyle(document.documentElement)
          .getPropertyValue(old.tintVar)
          .trim();
      }
      paint(oldCss as string);
      const oldRgb = read();

      const lin = (v: number) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      const lum = (c: [number, number, number]) =>
        0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
      const lab = (c: [number, number, number]): [number, number, number] => {
        const r = lin(c[0]);
        const g = lin(c[1]);
        const b = lin(c[2]);
        const f = (t: number) =>
          t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
        const xyz: [number, number, number] = [
          (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047,
          0.2126729 * r + 0.7151522 * g + 0.072175 * b,
          (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883,
        ].map(f) as [number, number, number];
        return [
          116 * xyz[1] - 16,
          500 * (xyz[0] - xyz[1]),
          200 * (xyz[1] - xyz[2]),
        ];
      };
      const a = lab(composite);
      const b = lab(oldRgb);
      const deltaE = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

      paint("#000");
      paint(style.color);
      const text = read();
      const lt = lum(text);
      const lc = lum(composite);
      const [hi, lo] = [Math.max(lt, lc), Math.min(lt, lc)];
      const contrast = (hi + 0.05) / (lo + 0.05);

      return { alpha, composite, old: oldRgb, deltaE, contrast };
    },
    { selector, old }
  );
}

const HOVER = "[data-slot=sidebar-content] a[href]:not([data-active])";
const ACTIVE = "[data-slot=sidebar-content] a[data-active]";

async function check(page: Page, theme: Theme, accent: string) {
  const hoverOld = { css: OLD_NEUTRAL[theme].hover };
  const activeOld =
    accent === "neutral"
      ? { css: OLD_NEUTRAL[theme].active }
      : { tintVar: OLD_TINT_VAR[theme] };

  await page.locator(HOVER).last().hover();
  await page.waitForTimeout(250); // the transition settles
  const hovered = await measure(page, `${HOVER}:hover`, hoverOld);
  const active = await measure(page, ACTIVE, activeOld);
  return { hovered, active };
}

async function expectPill(p: Probe, label: string, maxDeltaE = MAX_DELTA_E) {
  expect(p.alpha, `${label} alpha`).toBeLessThan(0.99);
  expect(p.deltaE, `${label} ΔE ${JSON.stringify(p)}`).toBeLessThanOrEqual(
    maxDeltaE
  );
  expect(p.contrast, `${label} contrast`).toBeGreaterThanOrEqual(MIN_CONTRAST);
}

test.describe("sidebar pill contrast and motif", () => {
  test.beforeAll(async ({ playwright, baseURL }) => {
    const admin = await playwright.request.newContext({
      baseURL,
      storageState: AUTH_FILE,
      extraHTTPHeaders: { Origin: baseURL ?? "" },
    });
    await admin.post("/api/profile/set-motif", { data: { input: "gorga" } });
    await admin.dispose();
  });

  test.afterAll(async ({ playwright, baseURL }) => {
    const admin = await playwright.request.newContext({
      baseURL,
      storageState: AUTH_FILE,
      extraHTTPHeaders: { Origin: baseURL ?? "" },
    });
    await admin.post("/api/profile/set-motif", { data: { input: "daily" } });
    await admin.post("/api/profile/set-accent-color", {
      data: { input: "neutral" },
    });
    await admin.dispose();
  });

  for (const theme of ["light", "dark"] as const) {
    for (const accent of ["neutral", "rose"]) {
      test(`${theme} ${accent}: hover and active are translucent and keep the look`, async ({
        page,
      }, info) => {
        // A short window pushes the last items down over the motif.
        await page.setViewportSize({ width: 1440, height: 520 });
        await saveProfile(page, "set-accent-color", accent);
        await open(page, theme);
        await expect(page.locator("[data-slot=sidebar-content]")).toBeVisible();
        const { hovered, active } = await check(page, theme, accent);
        if (SHOTS) {
          await page.screenshot({
            path: `${SHOTS}/sidebar-${info.project.name}-${theme}-${accent}.png`,
            clip: { x: 0, y: 0, width: 320, height: 520 },
          });
        }
        await expectPill(hovered, "hover");
        await expectPill(active, "active");
      });
    }
  }

  test("every accent role keeps the look in both themes", async ({ page }) => {
    for (const theme of ["light", "dark"] as const) {
      await open(page, theme);
      for (const accent of ACCENTS) {
        await page.evaluate(
          (a) => document.documentElement.setAttribute("data-accent", a),
          accent
        );
        const { active } = await check(page, theme, accent);
        await expectPill(
          active,
          `${theme} ${accent} active`,
          MAX_DELTA_E_SWEEP
        );
      }
    }
  });
});
