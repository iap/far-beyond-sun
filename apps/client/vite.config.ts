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
  },
});
