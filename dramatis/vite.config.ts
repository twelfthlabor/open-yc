import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// `--mode hosted` builds the static site, where books are generated in the visitor's browser.
// The default build talks to the Node server (src/cli.ts serve).
export default defineConfig(({ mode }) => ({
  root: "web",
  base: "/",
  plugins: [react()],
  define: { __HOSTED__: JSON.stringify(mode === "hosted") },
  worker: { format: "es" },
  build: {
    outDir: resolve(import.meta.dirname, "dist"),
    emptyOutDir: true,
    target: "es2022",
    chunkSizeWarningLimit: 4000,
  },
  server: {
    port: 5174,
    proxy: { "/api": { target: "http://127.0.0.1:47400", changeOrigin: false } },
  },
  test: { root: import.meta.dirname, include: ["tests/**/*.test.ts"], testTimeout: 30_000 },
}));
