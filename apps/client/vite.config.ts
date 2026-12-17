import { defineConfig } from "vite";

export default defineConfig({
  // OpenGame serves a static export with index.html at the output root.
  base: "./",
  server: {
    // Pinned: the server's default origin allowlist names Vite's 5173.
    // Auto-incrementing to another port would make the server reject dev.
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    target: "es2022",
    // The polyfill ships as an inline script, which the page's CSP
    // (script-src 'self') would block; es2022-target browsers all support
    // modulepreload natively.
    modulePreload: { polyfill: false },
  },
});
