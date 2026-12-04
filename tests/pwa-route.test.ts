import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InstanceBranding, LogoType } from "@/lib/instance-branding";

type Stored = { bytes: Uint8Array; type: LogoType };

const state = vi.hoisted(() => ({
  branding: null as unknown as InstanceBranding,
  logos: {} as Partial<Record<"light" | "dark", Stored>>,
}));

vi.mock("@/lib/instance-branding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instance-branding")>()),
  getBranding: vi.fn(async () => state.branding),
  getBrandLogoBytes: vi.fn(
    async (theme: "light" | "dark") => state.logos[theme] ?? null
  ),
}));

process.env.SECRETS_KEY ??= Buffer.alloc(32, 7).toString("base64");
const { app } = await import("@/server/app");
const { oklchToHex, themeColor } = await import("@/lib/pwa-icons");

// A 1x1 PNG, enlarged in the tests that need a bigger upload.
const SEED = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

function setBranding(patch: Partial<InstanceBranding>) {
  state.branding = {
    name: "Menara",
    company: null,
    accent: "neutral",
    logo: null,
    logoDark: null,
    version: "0",
    ...patch,
  };
}

beforeEach(() => {
  setBranding({});
  state.logos = {};
});

async function pngSize(res: Response) {
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/png");
  const bytes = new Uint8Array(await res.arrayBuffer());
  // The PNG signature, then the decoder's view of the size.
  expect(Array.from(bytes.slice(0, 8))).toEqual([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const meta = await new Bun.Image(bytes).metadata();
  return { width: meta.width, height: meta.height, bytes };
}

describe("oklchToHex", () => {
  it("converts Tailwind's oklch values to their sRGB hex", () => {
    expect(oklchToHex("oklch(20.5% 0 none)")).toBe("#171717");
    expect(oklchToHex("oklch(14.5% 0 none)")).toBe("#0a0a0a");
    expect(oklchToHex("oklch(39.6% 0.141 25.723)")).toBe("#82181a");
    expect(oklchToHex("oklch(37.9% 0.146 265.522)")).toBe("#1c398e");
  });

  it("takes the accent's logo step, or neutral-900", () => {
    expect(themeColor("neutral")).toBe("#171717");
    expect(themeColor("red")).toBe("#82181a");
  });
});

describe("GET /manifest.webmanifest", () => {
  it("describes the installable app from the instance branding", async () => {
    setBranding({ name: "ACME Ops", accent: "red", version: "kx1" });
    const res = await app.request("/manifest.webmanifest");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/manifest+json");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(await res.json()).toEqual({
      id: "/",
      name: "ACME Ops",
      short_name: "ACME Ops",
      start_url: "/",
      scope: "/",
      display: "standalone",
      theme_color: "#82181a",
      background_color: "#82181a",
      icons: [
        {
          src: "/brand/pwa/192.png?v=kx1-red",
          sizes: "192x192",
          type: "image/png",
          purpose: "any",
        },
        {
          src: "/brand/pwa/512.png?v=kx1-red",
          sizes: "512x512",
          type: "image/png",
          purpose: "any",
        },
        {
          src: "/brand/pwa/maskable-512.png?v=kx1-red",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
      ],
    });
  });

  it("shortens a long name for the home screen label", async () => {
    setBranding({ name: "ACME Infrastructure Operations" });
    const body = await (await app.request("/manifest.webmanifest")).json();
    expect(body.name).toBe("ACME Infrastructure Operations");
    expect(body.short_name).toBe("ACME");
  });
});

describe("GET /brand/pwa/:file", () => {
  it.each([
    ["192.png", 192],
    ["512.png", 512],
    ["maskable-512.png", 512],
    ["apple-touch-icon.png", 180],
    ["badge.png", 96],
  ])("renders %s from the built-in mark at %ipx", async (file, size) => {
    setBranding({ accent: "blue" });
    const res = await app.request(`/brand/pwa/${file}`);
    const png = await pngSize(res);
    expect(png).toMatchObject({ width: size, height: size });
    expect(res.headers.get("cache-control")).toBe("public, no-cache");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("etag")).toMatch(/^"pwa-[0-9a-z]+"$/);
  });

  it("answers an unknown icon with 404", async () => {
    const res = await app.request("/brand/pwa/64.png");
    expect(res.status).toBe(404);
  });

  it("answers a matching If-None-Match with 304", async () => {
    const first = await app.request("/brand/pwa/192.png");
    const etag = first.headers.get("etag") ?? "";
    const again = await app.request("/brand/pwa/192.png", {
      headers: { "If-None-Match": etag },
    });
    expect(again.status).toBe(304);
  });

  it("changes the icon with the accent", async () => {
    setBranding({ accent: "red" });
    const red = await app.request("/brand/pwa/192.png");
    setBranding({ accent: "green" });
    const green = await app.request("/brand/pwa/192.png");
    expect(red.headers.get("etag")).not.toBe(green.headers.get("etag"));
  });

  it("draws an uploaded raster logo instead of the mark", async () => {
    const logo = await new Bun.Image(SEED).resize(300, 100).png().bytes();
    const before = await app.request("/brand/pwa/512.png");
    state.logos.light = { bytes: logo, type: "image/png" };
    setBranding({ logo: { type: "image/png" }, version: "kx2" });
    const res = await app.request("/brand/pwa/512.png");
    expect(await pngSize(res)).toMatchObject({ width: 512, height: 512 });
    expect(res.headers.get("etag")).not.toBe(before.headers.get("etag"));
  });

  it("draws an uploaded SVG logo", async () => {
    state.logos.light = {
      bytes: new TextEncoder().encode(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path fill="#123456" d="M0 0h8v8H0z"/></svg>'
      ),
      type: "image/svg+xml",
    };
    setBranding({ logo: { type: "image/svg+xml" }, version: "kx3" });
    const res = await app.request("/brand/pwa/apple-touch-icon.png");
    expect(await pngSize(res)).toMatchObject({ width: 180, height: 180 });
  });

  it("falls back to the mark for an SVG resvg can't parse", async () => {
    setBranding({ accent: "teal" });
    const mark = await app.request("/brand/pwa/192.png");
    state.logos.light = {
      bytes: new TextEncoder().encode("<svg><not-closed"),
      type: "image/svg+xml",
    };
    setBranding({
      accent: "teal",
      logo: { type: "image/svg+xml" },
      version: "kx5",
    });
    const res = await app.request("/brand/pwa/192.png");
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe(mark.headers.get("etag"));
  });

  it("falls back to the mark when the upload can't be drawn", async () => {
    state.logos.light = {
      bytes: new TextEncoder().encode("not an image"),
      type: "image/png",
    };
    setBranding({ logo: { type: "image/png" }, version: "kx4" });
    const res = await app.request("/brand/pwa/192.png");
    expect(await pngSize(res)).toMatchObject({ width: 192, height: 192 });
  });
});
