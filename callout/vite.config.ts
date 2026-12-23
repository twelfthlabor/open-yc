import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: "web",
  base: "./",
  plugins: [react()],
  build: {
    outDir: resolve(import.meta.dirname, "dist"),
    emptyOutDir: true,
    rollupOptions: { input: ["index.html", "board.html"].map((f) => resolve(import.meta.dirname, "web", f)) },
  },
  test: { root: ".", include: ["tests/**/*.test.ts"], testTimeout: 15_000 },
});
