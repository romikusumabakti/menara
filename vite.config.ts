import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The SPA. In development Vite serves it on its own port and proxies the API,
// the favicon and the terminal WebSocket to the Bun server (PORT, default
// 3000) and the terminal sidecar (3001), so the browser sees one origin as in production,
// where the Bun server serves dist/client itself (server/static.ts).
// Must match the port the Bun server listens on (`PORT`).
const api = `http://localhost:${process.env.PORT ?? 3000}`;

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
