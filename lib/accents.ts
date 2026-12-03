import { z } from "zod";

/**
 * Accent colours a user can pick: `neutral` (the stock black/white tokens)
 * and every chromatic Tailwind palette, in hue order. The gray palettes are
 * left out: as an accent they read as neutral. The choice is stored per user in
 * `users.accent_color`, set on <html data-accent> by the root layout, and
 * mapped to Tailwind palette steps in web/styles.css.
 */
export const ACCENTS = [
  "neutral",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
] as const;
export type AccentColor = (typeof ACCENTS)[number];

/** The pickers' sections: neutral, then the colours. */
export const ACCENT_GROUPS: readonly (readonly AccentColor[])[] = [
  ["neutral"],
  [
    "red",
    "orange",
    "amber",
    "yellow",
    "lime",
    "green",
    "emerald",
    "teal",
    "cyan",
    "sky",
    "blue",
    "indigo",
    "violet",
    "purple",
    "fuchsia",
    "pink",
    "rose",
  ],
];

export const accentSchema = z.enum(ACCENTS);

export function isAccent(value: unknown): value is AccentColor {
  return (
    typeof value === "string" && (ACCENTS as readonly string[]).includes(value)
  );
}

/**
 * The accent to render for `user`. An unset or unknown stored value (a hand
 * edit, or a colour removed later) falls back to the instance accent (Admin ›
 * Instance › Branding; the SPA has it from /api/bootstrap) rather than
 * failing, like effectiveTimeZone does for zones.
 */
export function effectiveAccent(
  user: { accentColor?: string | null } | null | undefined,
  instanceAccent: AccentColor
): AccentColor {
  const stored = user?.accentColor;
  return isAccent(stored) ? stored : instanceAccent;
}

/** The built-in favicon, rendered per accent by server/routes/brand.ts. */
export const BRAND_ICON_SRC = "/brand/icon.svg";

/**
 * The favicon as /api/bootstrap describes it: the built-in mark
 * (`custom: false`), or the instance's uploaded logo (its SVG, or a PNG
 * rendered from a raster logo), versioned so a new upload is fetched.
 */
export type BootstrapIcon = {
  src: string;
  type: "image/svg+xml" | "image/png";
  custom: boolean;
  /** An uploaded logo with a dark variant: the favicon route can serve either. */
  hasDark?: boolean;
};

export type IconScheme = "light" | "dark";

/**
 * Favicon URL for `icon` painted in `accent` for the app's `scheme`. Only the
 * built-in mark takes the accent; an uploaded logo is shown as uploaded, and
 * takes the scheme only to pick its dark variant. No accent lets the route use
 * the instance accent; no scheme leaves it to the browser's.
 */
export function brandIconSrc(
  icon: BootstrapIcon,
  accent?: AccentColor,
  scheme?: IconScheme
): string {
  const params = new URLSearchParams();
  if (!icon.custom) {
    if (accent) params.set("accent", accent);
    if (scheme) params.set("scheme", scheme);
  } else if (icon.hasDark && scheme) {
    params.set("scheme", scheme);
  }
  const query = params.toString();
  if (!query) return icon.src;
  return `${icon.src}${icon.src.includes("?") ? "&" : "?"}${query}`;
}
