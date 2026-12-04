import { initWasm, Resvg } from "@resvg/resvg-wasm";
// Bun copies the file next to the server bundle and yields its path: relative
// to the bundle once built, absolute from source (resolved below).
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm" with { type: "file" };
import { ACCENT_PALETTE } from "@/lib/accent-palette";
import type { AccentColor } from "@/lib/accents";
import { BEACON_COLOR, LOGO_COLORS, logoShapes } from "@/lib/brand-logos";
import {
  getBrandLogoBytes,
  type InstanceBranding,
  type LogoType,
} from "@/lib/instance-branding";

/**
 * The installed app's PNG icons (web app manifest, apple-touch-icon and the
 * notification badge), drawn from the built-in mark or the uploaded logo.
 * Browsers and home screens need raster icons at fixed sizes; the favicon
 * routes only serve SVG (or a 64px PNG), so the SVG is rasterized here with
 * resvg compiled to WebAssembly: no native binary, so it runs the same from
 * source and in the runtime image, which ships no node_modules.
 */

export const PWA_ICONS = {
  "192.png": { size: 192, shape: "rounded" },
  "512.png": { size: 512, shape: "rounded" },
  // Android crops it to any shape inside the centre circle (80% across).
  "maskable-512.png": { size: 512, shape: "maskable" },
  // iOS rounds the corners itself and turns transparency black.
  "apple-touch-icon.png": { size: 180, shape: "square" },
  // The status bar glyph on Android: only the alpha channel shows.
  "badge.png": { size: 96, shape: "badge" },
} as const;

export type PwaIconFile = keyof typeof PWA_ICONS;
type Shape = (typeof PWA_ICONS)[PwaIconFile]["shape"];

export function isPwaIconFile(value: string): value is PwaIconFile {
  return Object.hasOwn(PWA_ICONS, value);
}

/**
 * An `oklch(L% C H)` colour (Tailwind's notation; `none` hue = 0) as sRGB
 * hex, clipped to the gamut. Manifests and resvg want plain sRGB.
 */
export function oklchToHex(css: string): string {
  const match = /^oklch\(\s*([\d.]+)%\s+([\d.]+)\s+([\d.]+|none)\s*\)$/.exec(
    css
  );
  if (!match) throw new Error(`Not an oklch() colour: ${css}`);
  const l = Number(match[1]) / 100;
  const c = Number(match[2]);
  const h = match[3] === "none" ? 0 : (Number(match[3]) * Math.PI) / 180;
  const a = c * Math.cos(h);
  const b = c * Math.sin(h);
  const l3 = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m3 = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s3 = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3,
  ];
  return `#${linear
    .map((v) => {
      const x = Math.min(1, Math.max(0, v));
      const srgb = x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
      return Math.round(srgb * 255)
        .toString(16)
        .padStart(2, "0");
    })
    .join("")}`;
}

/**
 * The installed app's colour (title bar, splash, icon tile): the accent's
 * logo step, the one the in-app mark takes in the light theme.
 */
export function themeColor(accent: AccentColor): string {
  return oklchToHex(
    accent === "neutral"
      ? LOGO_COLORS["neutral-900"]
      : ACCENT_PALETTE[accent].logoLight
  );
}

const svgDoc = (viewBox: number, body: string[]) =>
  [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewBox} ${viewBox}">`,
    ...body,
    "</svg>",
  ].join("");

/**
 * The tile under the artwork, on a 32-unit canvas (a maskable icon uses 36:
 * the same artwork with more margin, so it stays inside the safe circle).
 */
function tile(shape: Shape, fill: string): { canvas: number; rect: string } {
  if (shape === "badge") return { canvas: 24, rect: "" };
  const canvas = shape === "maskable" ? 36 : 32;
  const rx = shape === "rounded" ? ' rx="7"' : "";
  return {
    canvas,
    rect: `<rect width="${canvas}" height="${canvas}"${rx} fill="${fill}"/>`,
  };
}

/** The built-in mark (24-unit grid): light tower and amber beacon on the accent. */
function markSvg(shape: Shape, accent: AccentColor): string {
  const { slabs, beacon } = logoShapes();
  const { canvas, rect } = tile(shape, themeColor(accent));
  const tower =
    shape === "badge" ? "#ffffff" : oklchToHex(LOGO_COLORS["neutral-50"]);
  const light = shape === "badge" ? "#ffffff" : oklchToHex(BEACON_COLOR);
  // The mark spans 24 x 23 units; centre it on the canvas.
  const dx = (canvas - 24) / 2;
  const dy = (canvas - 23) / 2;
  return svgDoc(canvas, [
    rect,
    `<g transform="translate(${dx} ${dy})">`,
    ...slabs.map((d) => `<path fill="${tower}" d="${d}"/>`),
    `<path fill="${light}" d="${beacon}"/>`,
    "</g>",
  ]);
}

/**
 * An uploaded logo, fitted into the safe area on a white tile (the light
 * logo is drawn for a light background). The badge keeps only its shape.
 */
function logoSvg(shape: Shape, dataUri: string): string {
  const { canvas, rect } = tile(shape, "#ffffff");
  // A maskable icon's safe circle holds a square 56% of the canvas across.
  const box = shape === "maskable" ? 20 : 24;
  const at = (canvas - box) / 2;
  const filter =
    shape === "badge"
      ? '<filter id="w"><feColorMatrix type="matrix" values="0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 1 0"/></filter>'
      : "";
  return svgDoc(canvas, [
    rect,
    filter,
    `<image x="${at}" y="${at}" width="${box}" height="${box}" preserveAspectRatio="xMidYMid meet"${filter ? ' filter="url(#w)"' : ""} href="${dataUri}"/>`,
  ]);
}

/** The logo as a data URI resvg can draw: SVG as uploaded (sanitized), raster as PNG. */
async function logoDataUri(logo: {
  bytes: Uint8Array;
  type: LogoType;
}): Promise<string> {
  const [type, bytes] =
    logo.type === "image/svg+xml"
      ? [logo.type, logo.bytes]
      : ["image/png", await new Bun.Image(logo.bytes).png().bytes()];
  return `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
}

let wasm: Promise<void> | null = null;

function ready(): Promise<void> {
  wasm ??= Bun.file(new URL(resvgWasm, import.meta.url))
    .arrayBuffer()
    .then((bytes) => initWasm(bytes))
    .catch((error: unknown) => {
      wasm = null;
      throw error;
    });
  return wasm;
}

async function rasterize(svg: string, size: number): Promise<Uint8Array> {
  await ready();
  const resvg = new Resvg(svg, { fitTo: { mode: "width", value: size } });
  try {
    const image = resvg.render();
    try {
      return image.asPng();
    } finally {
      image.free();
    }
  } finally {
    resvg.free();
  }
}

/** Renders one icon; an upload resvg can't draw falls back to the mark. */
export async function renderPwaIcon(
  file: PwaIconFile,
  accent: AccentColor,
  logo: { bytes: Uint8Array; type: LogoType } | null
): Promise<Uint8Array> {
  const { size, shape } = PWA_ICONS[file];
  if (logo) {
    try {
      // An SVG nested as an <image> that fails to parse is skipped silently
      // (a blank tile), so parse it on its own first to catch that.
      if (logo.type === "image/svg+xml") {
        await ready();
        new Resvg(new TextDecoder().decode(logo.bytes)).free();
      }
      return await rasterize(logoSvg(shape, await logoDataUri(logo)), size);
    } catch (error) {
      console.error("Failed to draw the uploaded logo as an app icon:", error);
    }
  }
  return rasterize(markSvg(shape, accent), size);
}

export type PwaIcon = { bytes: Uint8Array; etag: string };

// Rendered once per branding version and accent; a change drops the old set.
let generation = "";
const icons = new Map<PwaIconFile, Promise<PwaIcon>>();

/** The icon for the current branding, cached; the ETag names its bytes. */
export function pwaIcon(
  branding: InstanceBranding,
  file: PwaIconFile
): Promise<PwaIcon> {
  const key = `${branding.version}|${branding.accent}|${branding.logo?.type ?? ""}`;
  if (key !== generation) {
    generation = key;
    icons.clear();
  }
  let icon = icons.get(file);
  if (!icon) {
    const promise = (async () => {
      const logo = branding.logo ? await getBrandLogoBytes("light") : null;
      const bytes = await renderPwaIcon(file, branding.accent, logo);
      return { bytes, etag: `"pwa-${Bun.hash(bytes).toString(36)}"` };
    })();
    promise.catch(() => {
      if (icons.get(file) === promise) icons.delete(file);
    });
    icons.set(file, promise);
    icon = promise;
  }
  return icon;
}
