import { join } from "node:path";
import type { Context, Hono } from "hono";
import { serveStatic } from "hono/bun";
import type { MiddlewareHandler } from "hono/types";
import {
  brandIcon,
  getBranding,
  type InstanceBranding,
} from "@/lib/instance-branding";
import { resolveRedirect } from "@/lib/redirects";
import type { AppEnv } from "@/server/context";
import { preferredLocale } from "@/server/middleware/locale";

// Production serving of the built SPA, mounted after every API route so a
// route always wins over a file or the fallback. In development the Vite dev
// server owns pages and assets (proxying /api here), so only the API's JSON 404
// is mounted.
//
// Paths are relative to the working directory — the repo root locally, WORKDIR
// /app in the image — where `bun dist/server/index.js` is started.

type StaticOptions = {
  /** The Vite build output. */
  clientDir?: string;
  /** Files served as-is at the site root (motif SVGs). */
  publicDir?: string;
};

// Never pages: the API, the favicon route, the built assets, the
// /.well-known discovery documents, the web app manifest and the service
// worker.
const NOT_PAGES =
  /^\/(api|brand|assets|\.well-known|manifest\.webmanifest|sw\.js)(?=\/|$)/;

// Content-hashed by Vite, so a URL's bytes never change.
const IMMUTABLE = "public, max-age=31536000, immutable";

// Serve a file under `root` if one exists. A path ending in `/` is never a file
// here; serveStatic would answer it with the directory's index.html, which for
// `/` would skip the locale redirect.
function files(root: string): MiddlewareHandler {
  const serve = serveStatic({ root });
  return (c, next) => (c.req.path.endsWith("/") ? next() : serve(c, next));
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

/**
 * index.html with the instance branding filled in: the instance name as the
 * <title>, the instance accent as `data-accent` on <html>, and the favicon
 * (an uploaded logo's, or the built-in mark). The build can't know them (an
 * admin sets them at runtime), and the SPA only applies them once
 * /api/bootstrap answers, so without this the first paint shows the generic
 * title, palette and icon.
 */
export function brandShell(html: string, b: InstanceBranding): string {
  const icon = brandIcon(b);
  // Function replacers only: a replacement string would expand `$&`, `$'`
  // and the like in the admin-set name.
  return (
    html
      .replace(
        /<title>[^<]*<\/title>/,
        () => `<title>${escapeHtml(b.name)}</title>`
      )
      .replace(/<html\b/, () => `<html data-accent="${escapeHtml(b.accent)}"`)
      // Versioned by what it shows: iOS keeps the icon it fetched when the app
      // was added to the Home Screen, so only a new URL brings a new one.
      .replace(
        /<link rel="apple-touch-icon" href="[^"]*"/,
        () =>
          `<link rel="apple-touch-icon" href="/brand/pwa/apple-touch-icon.png?v=${escapeHtml(`${b.version}-${b.accent}`)}"`
      )
      .replace(
        /<link rel="icon"[^>]*?(\s*\/?>)/,
        (_, end: string) =>
          `<link rel="icon" href="${escapeHtml(icon.src)}" type="${icon.type}"${end}`
      )
  );
}

export function mountStatic(
  app: Hono<AppEnv>,
  { clientDir = "./dist/client", publicDir = "./public" }: StaticOptions = {}
): void {
  // An unknown API path is a JSON error like every other API answer, never
  // the SPA: a client that parses JSON must not get index.html with a 200.
  app.notFound((c) =>
    c.req.path === "/api" || c.req.path.startsWith("/api/")
      ? c.json({ error: "Not Found" }, 404)
      : c.text("Not Found", 404)
  );

  if (process.env.NODE_ENV !== "production") return;

  // Read once: a deploy replaces the process along with the build. Branded
  // per request, since an admin can change the branding at any time
  // (getBranding caches it).
  let shell: Promise<string> | undefined;
  const serveShell = async (c: Context<AppEnv>) => {
    shell ??= Bun.file(join(clientDir, "index.html"))
      .text()
      .catch((error: unknown) => {
        shell = undefined;
        throw error;
      });
    const [html, branding] = await Promise.all([shell, getBranding()]);
    c.header("Cache-Control", "no-cache");
    return c.body(brandShell(html, branding), 200, {
      "Content-Type": "text/html; charset=utf-8",
    });
  };

  app.use("/assets/*", async (c, next) => {
    await next();
    if (c.res.ok) c.header("Cache-Control", IMMUTABLE);
  });
  app.get("/assets/*", files(clientDir), (c) => c.notFound());
  // The push service worker (public/sw.js): browsers check it for updates on
  // their own schedule, so every check revalidates, and it may control the
  // whole origin.
  app.use("/sw.js", async (c, next) => {
    await next();
    if (c.res.ok) {
      c.header("Cache-Control", "no-cache");
      c.header("Service-Worker-Allowed", "/");
    }
  });
  // The shell itself, whichever way it is asked for: branded, and revalidated
  // on every load, so a deploy's new asset hashes are picked up at once.
  app.get("/index.html", (c) => serveShell(c));
  app.get("*", files(clientDir), files(publicDir), async (c) => {
    // A miss under a non-page prefix is a 404, not the SPA: a script, image
    // or API client must never get index.html with a 200.
    if (NOT_PAGES.test(c.req.path)) return c.notFound();
    const redirect = resolveRedirect(
      c.req.path,
      preferredLocale(c.req.raw.headers)
    );
    if (redirect) {
      const query = new URL(c.req.url).search;
      return c.redirect(redirect.to + query, redirect.status);
    }
    return serveShell(c);
  });
}
