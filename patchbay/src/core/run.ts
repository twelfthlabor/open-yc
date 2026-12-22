// Runs a tool: the recorded requests, in order, with this run's values. Nothing here guesses. When the
// site answers differently from the recording, the run says what changed and returns no data.
import { siteOf } from "./har.ts";
import { readCsv } from "./csv.ts";
import { asksForCode, asksForPassword, hiddenField, metaContent, pageData, parsePage, readTables } from "./html.ts";
import { compare, compareColumns, compareTables } from "./shape.ts";
import { fillStep, safeDecode, type Values } from "./template.ts";
import { totp } from "./totp.ts";
import { PatchbayError, type FailureKind, type Input, type Json, type Result, type Scalar, type Step, type Take, type Tool } from "./types.ts";

const TIMEOUT_MS = 30_000;
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_REDIRECTS = 10;
/** The secret is the setup key. What is sent is the code it makes at that moment. */
const CODE = "{{secret.totp}}";
const USER_AGENT = "patchbay/0.1 (+https://github.com/twelfthlabor/open-yc)";

class Failure extends Error {
  kind: FailureKind;
  changes?: string[];
  constructor(kind: FailureKind, message: string, changes?: string[]) {
    super(message);
    this.kind = kind;
    this.changes = changes;
  }
}

/** What a step got back. The page and the JSON are parsed only when something asks for them. */
export class Page {
  readonly text: string;
  private doc: Document | null = null;
  constructor(text: string) {
    this.text = text;
  }
  get html(): Document {
    return (this.doc ??= parsePage(this.text));
  }
  get json(): Json | undefined {
    try {
      return JSON.parse(this.text) as Json;
    } catch {
      return undefined;
    }
  }
}

export function readTake(from: Take["from"], page: Page): Scalar | null {
  if ("field" in from) return hiddenField(page.html, from.field);
  if ("meta" in from) return metaContent(page.html, from.meta);
  if ("before" in from) {
    const start = page.text.indexOf(from.before);
    const end = start < 0 ? -1 : page.text.indexOf(from.after, start + from.before.length);
    return end < 0 ? null : page.text.slice(start + from.before.length, end);
  }
  let value = page.json;
  for (const key of from.json) value = value && typeof value === "object" ? (value as Record<string | number, Json>)[key] : undefined;
  return value === null || typeof value === "object" ? null : (value ?? null);
}

/** Cookies by host. A cookie set for a parent domain is sent to that domain's hosts only. */
class Jar {
  private cookies = new Map<string, { value: string; domain: string; exact: boolean }>();

  set(header: string, host: string): void {
    const [pair, ...attributes] = header.split(";").map((s) => s.trim());
    const name = pair.slice(0, pair.indexOf("="));
    const value = pair.slice(pair.indexOf("=") + 1);
    const get = (key: string) => attributes.find((a) => a.toLowerCase().startsWith(`${key}=`))?.slice(key.length + 1);
    const asked = get("domain")?.replace(/^\./, "").toLowerCase();
    if (asked && host !== asked && !(host.endsWith(`.${asked}`) && asked.includes("."))) return;
    const domain = asked ?? host;
    const expires = get("expires");
    const gone = Number(get("max-age") ?? 1) <= 0 || (get("max-age") === undefined && expires !== undefined && Date.parse(expires) <= Date.now());
    if (gone) this.cookies.delete(`${domain}/${name}`);
    else this.cookies.set(`${domain}/${name}`, { value, domain, exact: !asked });
  }

  for(host: string): [string, string][] {
    return [...this.cookies].filter(([, c]) => host === c.domain || (!c.exact && host.endsWith(`.${c.domain}`))).map(([key, c]) => [key.slice(key.indexOf("/") + 1), c.value]);
  }
}

export interface RunOptions {
  fetchImpl?: typeof fetch;
}

function checkInputs(tool: Tool, given: Record<string, unknown>): Values {
  const values: Values = new Map();
  for (const name of Object.keys(given)) {
    if (!tool.inputs.some((i) => i.name === name)) throw new Failure("input", `There is no input called "${name}". This tool takes: ${tool.inputs.map((i) => i.name).join(", ") || "nothing"}.`);
  }
  for (const input of tool.inputs) {
    const value = given[input.name];
    if (value === undefined || value === null) throw new Failure("input", `"${input.name}" is needed, for example ${JSON.stringify(input.example)}.`);
    values.set(`input.${input.name}`, coerce(input, value));
  }
  return values;
}

function coerce(input: Input, value: unknown): Scalar {
  if (input.type === "string" && (typeof value === "string" || typeof value === "number")) return String(value);
  if (input.type === "number" && (typeof value === "number" || (typeof value === "string" && value.trim())) && Number.isFinite(Number(value))) return Number(value);
  if (input.type === "boolean" && (typeof value === "boolean" || value === "true" || value === "false")) return String(value) === "true";
  throw new Failure("input", `"${input.name}" must be a ${input.type}.`);
}

async function send(step: Step, values: Values, jar: Jar, site: string, fetchImpl: typeof fetch): Promise<Page> {
  const request = fillStep(step, values);
  let url = new URL(request.url);
  let method = step.method;
  let body = request.body;
  const headers: Record<string, string> = { "user-agent": USER_AGENT, ...request.headers };
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const cookie = jar.for(url.hostname).map(([k, v]) => `${k}=${v}`).join("; ");
    let res: Response;
    let text: string;
    try {
      res = await fetchImpl(url.href, { method, body, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { ...headers, ...(cookie && { cookie }) } });
      for (const c of res.headers.getSetCookie()) jar.set(c, url.hostname);
      if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) throw new Failure("site", "The site's answer is over 20 MB.");
      text = await res.text();
    } catch (error) {
      if (error instanceof Failure) throw error;
      throw new Failure("network", `${url.hostname} did not answer.`);
    }
    const location = res.status >= 300 && res.status < 400 && res.headers.get("location");
    if (location) {
      const next = new URL(location, url);
      if (siteOf(next.hostname) !== site || (url.protocol === "https:" && next.protocol !== "https:")) throw new Failure("changed", `The site now sends this request to ${next.origin}, which was not in the recording.`);
      // Browsers turn a redirected form post into a plain page load.
      if (res.status !== 307 && res.status !== 308 && method !== "HEAD") {
        method = "GET";
        body = undefined;
        delete headers["content-type"];
      }
      if (next.origin !== url.origin) delete headers.authorization;
      url = next;
      continue;
    }
    const where = `${method} ${url.pathname}`;
    if (res.status === 401) throw new Failure("signed_out", `The site says you are signed out (401 for ${where}).`);
    if (res.status === 403 || res.status === 429) throw new Failure("refused", `The site refused this request (${res.status} for ${where}). ${res.status === 429 ? "It is being asked too often. Wait before trying again." : "Your account may not have access, or the site does not allow automated requests."}`);
    if (res.status === 404 || res.status === 410) throw new Failure("site", `The site found nothing there (${res.status} for ${where}).`);
    if (res.status >= 400) throw new Failure("site", `The site returned an error (${res.status} for ${where}).`);
    return new Page(text);
  }
  throw new Failure("site", "The site redirects in a loop.");
}

/** A page that asks for a password where data was expected means the session ended. */
function changed(page: Page, changes: string[]): Failure {
  if (asksForPassword(page.text)) return new Failure("signed_out", "The site showed its sign-in page instead of the data.");
  if (asksForCode(page.text)) return new Failure("signed_out", "The site asked for a two-factor code, and the recording does not show one. Record the sign-in again, or use a cookie.");
  return new Failure("changed", `The site's answer no longer matches the recording: ${changes.join("; ")}.`, changes);
}

function answer(tool: Tool, page: Page): Json {
  const want = tool.answer;
  if (want.type === "json") {
    const data = page.json;
    if (data === undefined) throw changed(page, ["the answer was JSON and is now a page"]);
    const changes = compare(want.shape, data);
    if (changes.length) throw changed(page, changes);
    return data;
  }
  if (want.type === "tables") {
    const changes = compareTables(want.tables, readTables(page.html));
    if (changes.length) throw changed(page, changes);
    return pageData(page.html, want.tables);
  }
  if (want.type === "csv") {
    if (/^\s*</.test(page.text)) throw changed(page, ["the answer was a file and is now a page"]);
    const { labels, rows } = readCsv(page.text);
    const changes = compareColumns(want.labels, labels);
    if (changes.length) throw changed(page, changes);
    return { rows };
  }
  if (asksForPassword(page.text) || asksForCode(page.text)) throw changed(page, []);
  return pageData(page.html, null);
}

export async function runTool(tool: Tool, inputs: Record<string, unknown>, secrets: Record<string, string | undefined>, options: RunOptions = {}): Promise<Result> {
  try {
    const values = checkInputs(tool, inputs);
    const jar = new Jar();
    for (const secret of tool.secrets) {
      const value = secrets[secret.name];
      if (!value && !secret.optional) throw new Failure("secret", `${secret.about} is needed. Set ${envName(tool, secret.name)}.`);
      if (value && secret.name === "cookie") for (const c of value.split(/;\s*/)) jar.set(c, new URL(tool.steps[0].origin).hostname);
      else if (value) values.set(`secret.${secret.name}`, value);
    }
    let page = new Page("");
    for (const step of tool.steps) {
      const host = new URL(step.origin).hostname;
      for (const [name, value] of jar.for(host)) values.set(`cookie.${name}`, safeDecode(value));
      const coded = JSON.stringify(step.body ?? "").includes(CODE);
      if (coded) values.set("secret.totp", await totp(secrets.totp ?? "").catch((error: Error) => { throw new Failure("secret", `${error.message} Check ${envName(tool, "totp")}.`); }));
      page = await send(step, values, jar, siteOf(host), options.fetchImpl ?? fetch);
      if (step.login && asksForPassword(page.text)) throw new Failure("signed_out", "The site did not accept the sign-in. Check the user name and password.");
      if (coded && asksForCode(page.text)) throw new Failure("signed_out", "The site did not accept the two-factor code. Check the setup key and this computer's clock. Many sites take a code only once, so wait 30 seconds between runs.");
      for (const take of step.takes) {
        const value = readTake(take.from, page);
        if (value === null) throw changed(page, [`"${take.name}" is no longer in the answer to ${step.method} ${step.path}`]);
        values.set(`${step.id}.${take.name}`, value);
      }
    }
    return { ok: true, data: answer(tool, page) };
  } catch (error) {
    if (error instanceof Failure) return { ok: false, kind: error.kind, message: error.message, ...(error.changes?.length && { changes: error.changes }) };
    // The stack overflowed while reading the page.
    if (error instanceof RangeError) return { ok: false, kind: "site", message: "The site's page is nested too deeply to read." };
    if (error instanceof PatchbayError) return { ok: false, kind: "input", message: error.message };
    throw error;
  }
}

/** Where a secret is read from. Each tool has its own, so one tool cannot be given another's password. */
export const envName = (tool: { name: string }, secret: string) => `PATCHBAY_${tool.name}_${secret}`.toUpperCase().replace(/[^A-Z0-9]+/g, "_");

/** Checks a tool file well enough to run it, since people edit and share them. */
export function parseTool(text: string): Tool {
  let tool: Tool;
  try {
    tool = JSON.parse(text) as Tool;
  } catch {
    throw new PatchbayError("That tool file is not valid JSON.");
  }
  const lists = [tool?.inputs, tool?.secrets, tool?.steps];
  if (tool?.patchbay !== 1 || !lists.every(Array.isArray) || !tool.steps.length) throw new PatchbayError("That is not a patchbay tool file.");
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(tool.name)) throw new PatchbayError("A tool's name must be lowercase letters, digits and underscores.");
  if (tool.effect !== "read" && tool.effect !== "write") throw new PatchbayError(`${tool.name}: "effect" must be "read" or "write".`);
  for (const step of tool.steps) {
    if (!/^https?:\/\/[^/]+$/.test(step.origin) || !step.path?.startsWith("/")) throw new PatchbayError(`${tool.name}: step ${step.id} has no valid address.`);
  }
  return tool;
}
