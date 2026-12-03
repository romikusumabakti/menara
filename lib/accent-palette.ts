import type { AccentColor } from "@/lib/accents";

export type TintedAccent = Exclude<AccentColor, "neutral">;
type Steps = {
  logoLight: number;
  logoDark: number;
  ringLight: number;
  ringDark: number;
};

export type LogoStep = "logoLight" | "logoDark";

/**
 * Tailwind steps per accent for the logo and focus ring. Logo: 900 light, 300
 * dark (the primary steps, so the logo reads as the accent). Ring: 500 light
 * and 400 dark, except where that falls below 3:1 against the page background
 * (WCAG 1.4.11): orange through sky use 600, yellow 700. web/styles.css binds the same steps; tests/accent-theme.test.ts
 * checks both agree.
 */
export const ACCENT_STEPS: Record<TintedAccent, Steps> = {
  red: { logoLight: 900, logoDark: 300, ringLight: 500, ringDark: 400 },
  orange: { logoLight: 900, logoDark: 300, ringLight: 600, ringDark: 400 },
  amber: { logoLight: 900, logoDark: 300, ringLight: 600, ringDark: 400 },
  yellow: { logoLight: 900, logoDark: 300, ringLight: 700, ringDark: 400 },
  lime: { logoLight: 900, logoDark: 300, ringLight: 600, ringDark: 400 },
  green: { logoLight: 900, logoDark: 300, ringLight: 600, ringDark: 400 },
  emerald: { logoLight: 900, logoDark: 300, ringLight: 600, ringDark: 400 },
  teal: { logoLight: 900, logoDark: 300, ringLight: 600, ringDark: 400 },
  cyan: { logoLight: 900, logoDark: 300, ringLight: 600, ringDark: 400 },
  sky: { logoLight: 900, logoDark: 300, ringLight: 600, ringDark: 400 },
  blue: { logoLight: 900, logoDark: 300, ringLight: 500, ringDark: 400 },
  indigo: { logoLight: 900, logoDark: 300, ringLight: 500, ringDark: 400 },
  violet: { logoLight: 900, logoDark: 300, ringLight: 500, ringDark: 400 },
  purple: { logoLight: 900, logoDark: 300, ringLight: 500, ringDark: 400 },
  fuchsia: { logoLight: 900, logoDark: 300, ringLight: 500, ringDark: 400 },
  pink: { logoLight: 900, logoDark: 300, ringLight: 500, ringDark: 400 },
  rose: { logoLight: 900, logoDark: 300, ringLight: 500, ringDark: 400 },
};

/**
 * The oklch values of the logo steps, copied from tailwindcss/theme.css for
 * the favicon's tower (which cannot read the page's CSS variables). Kept in
 * sync by tests/accent-palette.test.ts.
 */
export const ACCENT_PALETTE: Record<TintedAccent, Record<LogoStep, string>> = {
  red: {
    logoLight: "oklch(39.6% 0.141 25.723)",
    logoDark: "oklch(80.8% 0.114 19.571)",
  },
  orange: {
    logoLight: "oklch(40.8% 0.123 38.172)",
    logoDark: "oklch(83.7% 0.128 66.29)",
  },
  amber: {
    logoLight: "oklch(41.4% 0.112 45.904)",
    logoDark: "oklch(87.9% 0.169 91.605)",
  },
  yellow: {
    logoLight: "oklch(42.1% 0.095 57.708)",
    logoDark: "oklch(90.5% 0.182 98.111)",
  },
  lime: {
    logoLight: "oklch(40.5% 0.101 131.063)",
    logoDark: "oklch(89.7% 0.196 126.665)",
  },
  green: {
    logoLight: "oklch(39.3% 0.095 152.535)",
    logoDark: "oklch(87.1% 0.15 154.449)",
  },
  emerald: {
    logoLight: "oklch(37.8% 0.077 168.94)",
    logoDark: "oklch(84.5% 0.143 164.978)",
  },
  teal: {
    logoLight: "oklch(38.6% 0.063 188.416)",
    logoDark: "oklch(85.5% 0.138 181.071)",
  },
  cyan: {
    logoLight: "oklch(39.8% 0.07 227.392)",
    logoDark: "oklch(86.5% 0.127 207.078)",
  },
  sky: {
    logoLight: "oklch(39.1% 0.09 240.876)",
    logoDark: "oklch(82.8% 0.111 230.318)",
  },
  blue: {
    logoLight: "oklch(37.9% 0.146 265.522)",
    logoDark: "oklch(80.9% 0.105 251.813)",
  },
  indigo: {
    logoLight: "oklch(35.9% 0.144 278.697)",
    logoDark: "oklch(78.5% 0.115 274.713)",
  },
  violet: {
    logoLight: "oklch(38% 0.189 293.745)",
    logoDark: "oklch(81.1% 0.111 293.571)",
  },
  purple: {
    logoLight: "oklch(38.1% 0.176 304.987)",
    logoDark: "oklch(82.7% 0.119 306.383)",
  },
  fuchsia: {
    logoLight: "oklch(40.1% 0.17 325.612)",
    logoDark: "oklch(83.3% 0.145 321.434)",
  },
  pink: {
    logoLight: "oklch(40.8% 0.153 2.432)",
    logoDark: "oklch(82.3% 0.12 346.018)",
  },
  rose: {
    logoLight: "oklch(41% 0.159 10.272)",
    logoDark: "oklch(81% 0.117 11.638)",
  },
};
