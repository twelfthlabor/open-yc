import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PORTAL_PASSWORD, PORTAL_USER } from "../examples/portal.ts";
import { build, type BuildOptions } from "../src/core/build.ts";
import { readHar } from "../src/core/har.ts";

export const SECRETS = { user: PORTAL_USER, password: PORTAL_PASSWORD };

/** A recording made in real Chrome, pointed at the portal this test started. */
export const fixture = (name: string, base: string) => readFileSync(join(import.meta.dirname, "fixtures", `${name}.har`), "utf8").replaceAll("127.0.0.1:47611", new URL(base).host);

export const buildFrom = (name: string, base: string, options: BuildOptions) => build(readHar(fixture(name, base)), options);

interface Fake {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
  body?: unknown;
  form?: string;
  status?: number;
  type?: string;
  text?: string;
  json?: unknown;
  sets?: string[];
}
/** A recording written by hand, for cases the portal does not have. */
export function har(...entries: Fake[]): string {
  const list = (o: Record<string, string> = {}) => Object.entries(o).map(([name, value]) => ({ name, value }));
  return JSON.stringify({ log: { entries: entries.map((e) => ({
    request: { method: e.method ?? (e.body || e.form ? "POST" : "GET"), url: e.url, headers: list(e.headers), cookies: list(e.cookies), ...(e.body ? { postData: { mimeType: "application/json", text: JSON.stringify(e.body) } } : e.form ? { postData: { mimeType: "application/x-www-form-urlencoded", text: e.form } } : {}) },
    response: { status: e.status ?? 200, headers: [], cookies: (e.sets ?? []).map((name) => ({ name, value: "x" })), content: { mimeType: e.type ?? (e.json ? "application/json" : "text/html"), text: e.json ? JSON.stringify(e.json) : (e.text ?? "") } },
  })) } });
}
