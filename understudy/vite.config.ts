import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The dashboard lives in web/ and builds to dist/, which `understudy run` serves.
export default defineConfig({
  root: "web",
  base: "/",
  plugins: [react()],
  build: { outDir: resolve(import.meta.dirname, "dist"), emptyOutDir: true },
  server: { port: 5174, proxy: { "/api": { target: "http://127.0.0.1:4010", changeOrigin: false } } },
  test: { root: ".", include: ["tests/**/*.test.ts"], testTimeout: 15_000 },
});
