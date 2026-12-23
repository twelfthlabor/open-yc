// Works out a tool from a recording. Each value the browser sent is one of four things: something you
// typed (an input), something the site had just handed out (read again on every run), a secret (asked
// for at run time, never saved), or fixed.
import type { Exchange, Recording } from "./har.ts";
import { readCsv } from "./csv.ts";
import { readTables } from "./html.ts";
import { Page, readTake } from "./run.ts";
import { shapeOf } from "./shape.ts";
import { mapValues, type Place } from "./template.ts";
import { PatchbayError, type Answer, type Input, type Json, type Scalar, type Secret, type Step, type Take, type Tool } from "./types.ts";

export interface BuildOptions {
  name: string;
  description?: string;
  /** Values you typed in the recording, by the name each should have. */
  inputs?: Record<string, string>;
  /** The number of the request that answers. Chosen from the inputs when left out. */
  request?: number;
  effect?: "read" | "write";
  /** Sign in on every run (when the recording shows how), or use a cookie from your browser. */
  session?: "login" | "cookie";
}

export interface Built {
  tool: Tool;
  /** Things to check before trusting the tool. */
  notes: string[];
  request: Exchange;
}

const PASSWORD = /passw|pwd|passcode/i;
const SENSITIVE = /passw|pwd|passcode|secret|api[-_]?key|authorization|credential|token|\botp\b|cvv|\bpin\b/i;
const USER = /user|email|login|account/i;
const CODE = /otp|2fa|mfa|two.?factor|one.?time|verif|auth.*code|^(code|pin|token|passcode)$/i;
const TRACKING_COOKIE = /^(_g|_fbp|_hj|_uet|amplitude|ajs_|mp_|optimizely|intercom|ab\.)/i;

const isWrite = (method: string) => !/^(GET|HEAD)$/.test(method);
/** Long, unbroken and with digits: made by a machine, so probably different next time. */
const opaque = (s: string) => s.length >= 16 && /\d/.test(s) && /^[\w\-+/=.:%~]+$/.test(s) && !/^https?:|^\d{4}-\d\d-\d\d/.test(s);
const looksLikeId = (key: string, s: string) => /(^|_)id$|Id$|ID$|uuid|cursor/.test(key) && s.length >= 3;

function toStep(ex: Exchange): Step {
  const keep = ex.headers.filter(([name]) => name === "accept" || name === "authorization" || (/^x-|csrf|xsrf/.test(name) && !/^x-(browser|sec-|client-data)/.test(name)));
  // Many sites check where a form was sent from.
  if (isWrite(ex.method)) {
    const referer = ex.headers.find(([name]) => name === "referer")?.[1];
    keep.push(["origin", ex.url.origin], ["referer", referer ? referer.split("?")[0] : `${ex.url.origin}/`]);
  }
  return { id: `s${ex.number}`, method: ex.method, origin: ex.url.origin, path: ex.url.pathname, query: [...ex.url.searchParams], headers: Object.fromEntries(keep), ...(ex.body && { body: ex.body }), takes: [] };
}

function valuesOf(ex: Exchange): { value: string; key: string; place: Place }[] {
  const found: { value: string; key: string; place: Place }[] = [];
  mapValues(toStep(ex), (value, key, place) => {
    if (place !== "header") found.push({ value: String(value), key, place });
    return value;
  });
  return found;
}

const signsIn = (ex: Exchange) => isWrite(ex.method) && valuesOf(ex).some((v) => PASSWORD.test(v.key));
const isCode = (key: string, value: string) => CODE.test(key) && /^\d{6}$/.test(value);

/** The two-factor code sent straight after a password, the last one if the first was mistyped. */
function codeAfter(login: Exchange, rec: Recording, request: Exchange): Exchange | undefined {
  const writes = rec.exchanges.filter((ex) => ex.number > login.number && ex.number < request.number && isWrite(ex.method));
  const other = writes.findIndex((ex) => !valuesOf(ex).some((v) => isCode(v.key, v.value)));
  return writes.slice(0, other < 0 ? undefined : other).filter((ex) => ex.response.status < 400).at(-1);
}

/** Short values such as "1" are everywhere, so they only count under the same name. */
function matches(input: string, example: string, key: string, value: string): boolean {
  return value === example && (example.length >= 3 || key.toLowerCase() === input.toLowerCase());
}

function chooseRequest(rec: Recording, inputs: [string, string][]): Exchange {
  const score = (ex: Exchange) => inputs.filter(([name, example]) => valuesOf(ex).some((v) => matches(name, example, v.key, v.value) || (example.length >= 4 && v.value.includes(example)))).length * 10 + { json: 3, csv: 3, html: 2, other: 0 }[ex.response.kind];
  const usable = rec.exchanges.filter((ex) => ex.response.status < 400 && !signsIn(ex));
  const best = usable.reduce<Exchange | null>((a, b) => (a && score(a) > score(b) ? a : b), null);
  if (!best) throw new PatchbayError("Nothing in that recording can be turned into a tool: every request failed or signed in.");
  return best;
}

export function build(rec: Recording, options: BuildOptions): Built {
  const name = options.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) throw new PatchbayError("Give the tool a name that starts with a letter, such as search_orders.");
  const examples = Object.entries(options.inputs ?? {});
  for (const [input, example] of examples) {
    if (!/^[A-Za-z][\w-]*$/.test(input)) throw new PatchbayError(`"${input}" cannot be an input's name. Use letters, digits and underscores.`);
    if (example === "") throw new PatchbayError(`Say what you typed for "${input}" in the recording.`);
  }
  const request = options.request === undefined ? chooseRequest(rec, examples) : rec.exchanges.find((ex) => ex.number === options.request);
  if (!request) throw new PatchbayError(`There is no request ${options.request}. The recording has 1 to ${rec.exchanges.length}.`);
  if (signsIn(request)) throw new PatchbayError("That request signs in. Choose the one that returns what you want.");

  const login = rec.exchanges.filter((ex) => ex.number < request.number && ex.response.status < 400 && signsIn(ex)).at(-1);
  const code = login && codeAfter(login, rec, request);
  const signing = (ex: Exchange) => signsIn(ex) || ex === code;

  const notes: string[] = [];
  const steps = new Map<Exchange, Step>();
  const secrets = new Map<string, Secret>();
  const inputs = new Map<string, Input>();
  const pages = new Map<Exchange, Page>();
  /** The real values of secrets, to prove at the end that none was written into the tool. */
  const hidden = rec.exchanges.flatMap((ex) => ex.cookies.map(([, v]) => v)).filter((v) => v.length >= 8 && opaque(v));

  const pageOf = (ex: Exchange) => {
    if (!pages.has(ex)) pages.set(ex, new Page(ex.response.text));
    return pages.get(ex)!;
  };

  const secret = (key: string, value: string, about: string) => {
    const id = key.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "secret";
    secrets.set(id, { name: id, about });
    if (value.length >= 4) hidden.push(value);
    return `{{secret.${id}}}`;
  };

  /** Finds where the site handed out a value before this request, and reads it from there on each run. */
  const handedOut = (key: string, value: string, before: Exchange): string | null => {
    for (const ex of rec.exchanges.filter((e) => e.number < before.number && e.response.status < 400).reverse()) {
      // Pages and JSON may escape anything but plain characters, so only those can be ruled out by a text search.
      if (/^[\w.-]*$/.test(value) && !ex.response.text.includes(value)) continue;
      const page = pageOf(ex);
      const from = places(ex, page, value).find((place) => String(readTake(place, page)) === value);
      if (!from) continue;
      const step = need(ex);
      const same = step.takes.find((t) => JSON.stringify(t.from) === JSON.stringify(from));
      if (same) return `{{${step.id}.${same.name}}}`;
      const base = key.replace(/[^\w-]+/g, "_") || "value";
      let takeName = base;
      for (let n = 2; step.takes.some((t) => t.name === takeName); n++) takeName = `${base}_${n}`;
      step.takes.push({ name: takeName, from });
      if ("json" in from && from.json.some((k) => typeof k === "number")) notes.push(`"${key}" is always taken from item ${Number(from.json.find((k) => typeof k === "number")) + 1} of the list that ${ex.method} ${ex.url.pathname} returns. If you picked that item yourself, make it an input: ${key.replace(/[^\w-]+/g, "_") || "id"}=${value}`);
      return `{{${step.id}.${takeName}}}`;
    }
    return null;
  };

  const decide = (ex: Exchange, login: boolean) => (value: Scalar, key: string, place: Place): Scalar => {
    const text = String(value);
    if (text === "") return value;
    const sensitive = SENSITIVE.test(key);
    if ((place !== "header" || key === "referer") && !PASSWORD.test(key)) {
      for (const [input, example] of examples) {
        if (place !== "header" && matches(input, example, key, text)) {
          inputs.set(input, { name: input, type: typeof value as Input["type"], example: value });
          return `{{input.${input}}}`;
        }
        if (example.length >= 4 && typeof value === "string" && text.includes(example)) {
          inputs.set(input, inputs.get(input) ?? { name: input, type: "string", example });
          return text.replaceAll(example, `{{input.${input}}}`);
        }
      }
    }
    // "Bearer abc": only the second part is the secret.
    const [, scheme, core] = (place === "header" && /^((?:Bearer|Token|Basic)\s+)(.+)$/i.exec(text)) || [null, "", text];
    if (ex === code && place !== "header" && isCode(key, core)) {
      secrets.set("totp", { name: "totp", about: `The two-factor setup key for ${rec.site}, the long code shown beside the QR code, not a six-digit one` });
      hidden.push(core);
      notes.push("Your sign-in asks for a six-digit code. The tool can make those itself if they come from an authenticator app. If yours come by text message or email, build it with a cookie instead.");
      return "{{secret.totp}}";
    }
    const cookie = core.length >= 8 && ex.cookies.find(([, v]) => v === core || decodeURIComponentSafe(v) === core);
    if (cookie) return `${scheme}{{cookie.${cookie[0]}}}`;
    if (!PASSWORD.test(key) && (sensitive || opaque(core) || looksLikeId(key, core) || /csrf|xsrf|nonce|viewstate/i.test(key))) {
      const slot = handedOut(key, core, ex);
      if (slot) return `${scheme}${slot}`;
    }
    if (login && USER.test(key) && place !== "path" && place !== "header") return secret(key, core, `The user name for ${rec.site}`);
    if (sensitive) return `${scheme}${secret(key, core, PASSWORD.test(key) ? `The password for ${rec.site}` : `"${key}", which the browser sent to ${rec.site},`)}`;
    if (opaque(core) && place !== "header") notes.push(`"${key || core.slice(0, 12)}" in ${ex.method} ${ex.url.pathname} looks made up by the site, but nothing in the recording shows where it came from. It is fixed, and may stop working.`);
    else if (place === "path" && /^\d{3,}$/.test(text)) notes.push(`Always uses ${text} in ${ex.url.pathname}. To choose it each time, make it an input: ${singular(key)}=${text}`);
    return value;
  };

  function need(ex: Exchange): Step {
    const known = steps.get(ex);
    if (known) return known;
    const login = signing(ex);
    const step = toStep(ex);
    if (login) step.login = true;
    steps.set(ex, step);
    Object.assign(step, { ...mapValues(step, decide(ex, login)), takes: step.takes });
    return step;
  }

  need(request);

  // ---- Staying signed in ----
  const setterOf = (cookie: string, before: Exchange) => rec.exchanges.filter((ex) => ex.number < before.number && ex.response.sets.includes(cookie)).at(-1);
  const useCookie = (optional: boolean) => secrets.set("cookie", { name: "cookie", about: `A Cookie header from a browser signed in to ${rec.site}`, ...(optional && { optional }) });
  if (login && options.session !== "cookie") {
    for (const ex of code ? [login, code] : [login]) {
      need(ex);
      for (const [cookie] of ex.cookies) {
        const setter = setterOf(cookie, ex);
        if (setter) need(setter);
      }
    }
  } else if (login || options.session === "cookie") {
    for (const ex of [...steps.keys()]) if (signing(ex)) throw new PatchbayError("This request needs a value that only the sign-in returns, so a cookie is not enough. Build it with the sign-in.");
    useCookie(false);
  } else {
    const outside = request.cookies.filter(([cookie]) => !TRACKING_COOKIE.test(cookie)).filter(([cookie]) => {
      const setter = setterOf(cookie, request);
      if (setter && !signing(setter)) need(setter);
      return !setter;
    });
    if (outside.length) {
      useCookie(true);
      notes.push(`Your browser already had cookies for this site (${outside.slice(0, 5).map(([c]) => c).join(", ")}). If the site needs you signed in, give the tool a cookie.`);
    } else if (!rec.exchanges.some((ex) => ex.cookies.length || ex.response.sets.length)) {
      useCookie(true);
      notes.push("The recording has no cookies in it. Browsers leave them out unless you export with sensitive data. If the site needs you signed in, record the sign-in too or give the tool a cookie.");
    }
  }

  const missing = examples.filter(([input]) => !inputs.has(input));
  if (missing.length) {
    const sent = [...new Set([...steps.keys()].flatMap((ex) => (signing(ex) ? [] : valuesOf(ex).filter((v) => !SENSITIVE.test(v.key) && v.value && !opaque(v.value) && (v.place !== "path" || /\d/.test(v.value))).map((v) => `${v.key || "value"}=${v.value.slice(0, 40)}`))))];
    throw new PatchbayError(`The recording never sends ${missing.map(([input, example]) => `${input}=${example}`).join(" or ")}. It sends: ${sent.join(", ") || "nothing you could change"}.`);
  }
  const skippedWrites = rec.exchanges.filter((ex) => ex.number < request.number && isWrite(ex.method) && !steps.has(ex) && !signing(ex) && ex.response.kind !== "other");
  if (isWrite(request.method) && skippedWrites.length) notes.push(`Earlier in the recording you also sent ${skippedWrites.map((ex) => `${ex.method} ${ex.url.pathname}`).join(", ")}. The tool does not repeat that.`);

  const ordered = [...steps].sort(([a], [b]) => a.number - b.number).map(([, step]) => step);
  const effect = options.effect ?? (ordered.some((s) => isWrite(s.method) && !s.login) ? "write" : "read");
  if (effect === "write" && !options.effect) notes.push(`Marked as changing things, because it sends ${request.method} ${request.url.pathname}. If that only searches, set the effect to read.`);
  const tool: Tool = {
    patchbay: 1,
    name,
    description: options.description?.trim() || `${request.method} ${request.url.pathname} on ${request.url.hostname}`,
    effect,
    inputs: examples.map(([input]) => inputs.get(input)!),
    secrets: [...secrets.values()],
    steps: ordered,
    answer: answerOf(request, pageOf(request)),
  };
  if (tool.answer.type === "text" && request.response.kind === "html") notes.push("That page has no tables, so the tool returns its text. It cannot tell you if the site changes.");

  if (tool.answer.type === "csv" && !tool.answer.labels.length) notes.push("Your browser saved that file without recording what was in it. The tool returns its rows, but cannot tell you if its columns change.");

  const written = JSON.stringify(tool);
  if (hidden.some((v) => written.includes(v) || written.includes(encodeURIComponent(v)))) throw new PatchbayError("A password or cookie from the recording also appears in a value the tool would keep, so it was not saved. Record again with a different value there.");
  return { tool, notes: [...new Set(notes)], request };
}

/** Every way the page could give this value. The caller keeps the first that reads back correctly. */
function places(ex: Exchange, page: Page, value: string): Take["from"][] {
  if (ex.response.kind === "json") return paths(ex.response.json ?? null, value).map((json) => ({ json }));
  if (ex.response.kind !== "html") return [];
  const named = (tag: string, attribute: string) => Array.from(page.html.querySelectorAll(tag)).filter((el) => el.getAttribute(attribute) === value).map((el) => el.getAttribute("name") ?? "").filter(Boolean);
  const found: Take["from"][] = [...named("input", "value").map((field) => ({ field })), ...named("meta", "content").map((meta) => ({ meta }))];
  if (opaque(value)) {
    // A token inside a script. The text just before it finds it again, using as little of it as works.
    const at = page.text.indexOf(value);
    for (const length of [12, 24, 48]) found.push({ before: page.text.slice(Math.max(0, at - length), at), after: page.text.slice(at + value.length, at + value.length + 1) });
  }
  return found;
}

function paths(json: Json, value: string, at: (string | number)[] = []): (string | number)[][] {
  if (json === null) return [];
  if (typeof json !== "object") return String(json) === value ? [at] : [];
  return (Array.isArray(json) ? json.map((v, i) => [i, v] as const) : Object.entries(json)).flatMap(([k, v]) => paths(v as Json, value, [...at, k]));
}

function answerOf(ex: Exchange, page: Page): Answer {
  if (ex.response.kind === "json") return { type: "json", shape: shapeOf(ex.response.json ?? null) };
  if (ex.response.kind === "csv") return { type: "csv", labels: readCsv(page.text).labels };
  const tables = ex.response.kind === "html" ? readTables(page.html).map(({ name, labels }) => ({ name, labels })) : [];
  return tables.length ? { type: "tables", tables } : { type: "text" };
}

const singular = (key: string) => key.replace(/[^\w-]+/g, "_").replace(/ies$/, "y").replace(/s$/, "") || "id";

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Values the tool always sends as recorded, for offering as inputs. */
export function fixedValues(tool: Tool): { key: string; value: string }[] {
  const found = new Map<string, { key: string; value: string }>();
  for (const step of tool.steps.filter((s) => !s.login)) {
    mapValues(step, (value, key, place) => {
      const text = String(value);
      if (place !== "header" && text && !text.includes("{{") && (place !== "path" || /\d/.test(text))) found.set(`${key}=${text}`, { key: place === "path" ? singular(key) : key || "value", value: text });
      return value;
    });
  }
  return [...found.values()];
}
