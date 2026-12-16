import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { EMOJIBASE_BASE_PATH, EMOJIBASE_LOCALES } from "./lib/emojibase";

// The SPA. In development Vite serves it on its own port and proxies the API,
// the favicon and the terminal WebSocket to the Bun server (PORT, default
// 3000) and the terminal sidecar (3001), so the browser sees one origin as in production,
// where the Bun server serves dist/client itself (server/static.ts).
// Must match the port the Bun server listens on (`PORT`).
const api = `http://localhost:${process.env.PORT ?? 3000}`;

// The emoji picker's data (lib/emojibase.ts): emitted into the build under
// /assets, and served from node_modules by the dev server.
function emojibaseData(): Plugin {
  const dir = dirname(
    createRequire(import.meta.url).resolve("emojibase-data/package.json")
  );
  const files = EMOJIBASE_LOCALES.flatMap((locale) =>
    ["data.json", "messages.json"].map((name) => `${locale}/${name}`)
  );
  return {
    name: "menara:emojibase-data",
    configureServer(server) {
      server.middlewares.use(`${EMOJIBASE_BASE_PATH}/`, (req, res, next) => {
        const file = (req.url ?? "").split("?")[0]?.replace(/^\//, "") ?? "";
        if (!files.includes(file)) return next();
        res.setHeader("Content-Type", "application/json");
        res.end(readFileSync(join(dir, file)));
      });
    },
    generateBundle() {
      for (const file of files) {
        this.emitFile({
          type: "asset",
          fileName: `${EMOJIBASE_BASE_PATH.slice(1)}/${file}`,
          source: readFileSync(join(dir, file)),
        });
      }
    },
  };
}

export default defineConfig({
  plugins: [
    // Before react(): it generates web/routeTree.gen.ts and splits each
    // route's component into its own chunk.
    tanstackRouter({
      target: "react",
      autoCodeSplitting: true,
      routesDirectory: "web/routes",
      generatedRouteTree: "web/routeTree.gen.ts",
    }),
    react(),
    tailwindcss(),
    emojibaseData(),
  ],
  resolve: {
    tsconfigPaths: true,
    // class-variance-authority imports clsx; cn ships a drop-in clsx, so the
    // bundle carries one class-joining implementation.
    alias: { clsx: "cn" },
  },
  build: {
    outDir: "dist/client",
    rolldownOptions: {
      output: {
        // Zod and web/zod-config share one chunk, so `jitless` is set as soon
        // as Zod loads. Imported first in main.tsx is not enough: a shared
        // chunk that builds schemas at its top level (lib/validation) runs
        // before the entry chunk's body, and Zod would probe `new Function`
        // (a CSP violation) before the config ran. e2e/csp.spec.ts covers it.
        codeSplitting: {
          groups: [
            {
              name: "zod",
              test: /[\\/]node_modules[\\/]zod[\\/]|[\\/]web[\\/]zod-config\.ts$/,
            },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      "/api": api,
      "/brand": api,
      // public/sw.js is served by Vite itself (the public dir).
      "/manifest.webmanifest": api,
      "/ws/terminal": { target: "ws://localhost:3001", ws: true },
    },
  },
});
