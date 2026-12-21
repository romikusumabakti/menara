import { getBranding } from "@/lib/instance-branding";
import { PWA_ICONS, type PwaIconFile, themeColor } from "@/lib/pwa-icons";
import { publicRouter } from "@/server/router";

/**
 * The web app manifest, which makes the app installable (and, on iOS, able
 * to receive Web Push once added to the Home Screen). Public: it holds only
 * what the signed-out pages show. index.html links it with
 * crossorigin="use-credentials" all the same: a manifest is fetched without
 * cookies otherwise, and a sign-in proxy in front of Menara (Cloudflare
 * Access) would answer that request with a redirect to its login.
 * Built per request from the branding (cached by getBranding), revalidated
 * on every load so a rename or a new accent reaches installed apps.
 */

// Home screens cut labels at about 12 characters.
const SHORT_NAME_MAX = 12;

function shortName(name: string): string {
  if (name.length <= SHORT_NAME_MAX) return name;
  const first = name.split(/\s+/)[0] ?? "";
  return first.length > 0 && first.length <= SHORT_NAME_MAX
    ? first
    : name.slice(0, SHORT_NAME_MAX);
}

const MANIFEST_ICONS: { file: PwaIconFile; purpose: "any" | "maskable" }[] = [
  { file: "192.png", purpose: "any" },
  { file: "512.png", purpose: "any" },
  { file: "maskable-512.png", purpose: "maskable" },
];

export const pwaRouter = publicRouter().get(
  "/manifest.webmanifest",
  async (c) => {
    const branding = await getBranding();
    const color = themeColor(branding.accent);
    // The query names what the icon shows, so an install picks up a new one.
    const v = `${branding.version}-${branding.accent}`;
    const manifest = {
      id: "/",
      name: branding.name,
      short_name: shortName(branding.name),
      start_url: "/",
      scope: "/",
      display: "standalone",
      theme_color: color,
      background_color: color,
      icons: MANIFEST_ICONS.map(({ file, purpose }) => {
        const { size } = PWA_ICONS[file];
        return {
          src: `/brand/pwa/${file}?v=${v}`,
          sizes: `${size}x${size}`,
          type: "image/png",
          purpose,
        };
      }),
    };
    return c.body(JSON.stringify(manifest), 200, {
      "Content-Type": "application/manifest+json",
      "Cache-Control": "no-cache",
    });
  }
);
