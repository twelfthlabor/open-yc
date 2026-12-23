import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const here = (p: string) => resolve(import.meta.dirname, p);

// `--mode site` builds the hosted pages: a landing page, and the dashboard with the simulators
// running in the browser. Node's modules are swapped for small browser versions.
const site = {
  root: "site",
  publicDir: here("web/public"),
  resolve: {
    alias: [
      { find: "node:crypto", replacement: here("site/src/node/crypto.ts") },
      { find: /^.*\/sims\/(kalshi|modal|word)\.ts$/, replacement: here("site/src/node/absent.ts") },
    ],
  },
  build: { outDir: here("dist-site"), emptyOutDir: true, rollupOptions: { input: { index: here("site/index.html"), app: here("site/app.html") } } },
};

// The dashboard lives in web/ and builds to dist/, which `understudy run` serves.
export default defineConfig(({ mode }) => ({
  root: "web",
  base: "/",
  plugins: [react()],
  build: { outDir: here("dist"), emptyOutDir: true },
  ...(mode === "site" ? site : {}),
  server: { port: 5174, proxy: { "/api": { target: "http://127.0.0.1:4010", changeOrigin: false } } },
  test: { root: ".", include: ["tests/**/*.test.ts"], testTimeout: 15_000 },
}));
