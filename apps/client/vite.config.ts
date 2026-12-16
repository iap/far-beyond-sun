import { defineConfig } from "vite";

export default defineConfig({
  // OpenGame serves a static export with index.html at the output root.
  base: "./",
  build: {
    outDir: "dist",
    target: "es2022",
  },
});
