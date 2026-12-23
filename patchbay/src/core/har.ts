// Reads a HAR file (what dev tools save from the Network tab) and keeps only the site's own requests
// that carry data: no images, scripts, trackers or browser extensions.
import { PatchbayError, type Body, type Json } from "./types.ts";

export interface Exchange {
  /** Position among the kept requests, counting from 1, as shown to people. */
  number: number;
  method: string;
  url: URL;
  headers: [string, string][];
  /** Cookie names and values the browser sent. Empty in recordings that leave cookies out. */
  cookies: [string, string][];
  body?: Body;
  response: {
    status: number;
    kind: "json" | "html" | "csv" | "other";
    text: string;
    json?: Json;
    /** Names of cookies set here or on a redirect along the way. */
    sets: string[];
  };
}

export interface Recording {
  site: string;
  exchanges: Exchange[];
  /** Requests to other sites that were left out, by host. */
  skipped: Record<string, number>;
}

interface NameValue {
  name: string;
  value: string;
}
interface HarEntry {
  request: { method: string; url: string; headers?: NameValue[]; cookies?: NameValue[]; postData?: { mimeType?: string; text?: string; params?: { name: string; value?: string }[] } };
  response: { status: number; headers?: NameValue[]; cookies?: NameValue[]; redirectURL?: string; content?: { mimeType?: string; text?: string; encoding?: string } };
}

/** The part of a host name that one owner controls, so app.example.com and api.example.com match. */
export function siteOf(host: string): string {
  if (/^[\d.]+$/.test(host) || host.includes(":") || !host.includes(".")) return host;
  const labels = host.split(".");
  // shortcut: treats co.uk, com.au and the like as suffixes by their length, use the public suffix list if it misfires.
  const suffix = labels.length > 2 && labels.at(-1)!.length === 2 && labels.at(-2)!.length <= 3 ? 3 : 2;
  return labels.slice(-suffix).join(".");
}

function decode(content: { text?: string; encoding?: string } | undefined): string {
  if (!content?.text) return "";
  if (content.encoding !== "base64") return content.text;
  return new TextDecoder().decode(Uint8Array.from(atob(content.text), (c) => c.charCodeAt(0)));
}

function kindOf(mime: string, text: string, file: string): Exchange["response"]["kind"] {
  if (/json/i.test(mime)) return "json";
  if (/html/i.test(mime)) return "html";
  if (/\bcsv\b|comma-separated/i.test(mime) || /\.csv\b/i.test(file)) return "csv";
  return /^\s*[[{]/.test(text) && /^text\/plain/i.test(mime) ? "json" : "other";
}

function readBody(post: HarEntry["request"]["postData"]): Body | undefined {
  if (!post || (!post.text && !post.params?.length)) return undefined;
  const type = post.mimeType ?? "text/plain";
  if (/json/i.test(type) && post.text) {
    try {
      return { json: JSON.parse(post.text) as Json };
    } catch {
      return { text: post.text, type };
    }
  }
  if (/x-www-form-urlencoded/i.test(type)) return { form: post.text ? [...new URLSearchParams(post.text)] : post.params!.map((p) => [p.name, decodeURIComponent((p.value ?? "").replace(/\+/g, " "))]) };
  if (/multipart/i.test(type)) throw new PatchbayError("This recording uploads a file, which patchbay cannot replay.");
  return { text: post.text ?? "", type };
}

export function readHar(text: string): Recording {
  let entries: HarEntry[];
  try {
    entries = (JSON.parse(text) as { log: { entries: HarEntry[] } }).log.entries;
    if (!Array.isArray(entries)) throw new Error();
  } catch {
    throw new PatchbayError("That is not a HAR file. In the browser's dev tools, open Network, do the task, then choose Export HAR.");
  }
  const first = entries.find((e) => /html|json/i.test(e.response?.content?.mimeType ?? "")) ?? entries[0];
  if (!first) throw new PatchbayError("That recording is empty.");
  const site = siteOf(new URL(first.request.url).hostname);

  const skipped: Record<string, number> = {};
  const exchanges: Exchange[] = [];
  let redirect: { to: string; exchange: Exchange } | null = null;
  for (const e of entries) {
    if (!/^https?:/.test(e.request?.url ?? "") || !e.response) continue;
    const url = new URL(e.request.url);
    if (siteOf(url.hostname) !== site) {
      skipped[url.hostname] = (skipped[url.hostname] ?? 0) + 1;
      continue;
    }
    const body = decode(e.response.content);
    const kind = kindOf(e.response.content?.mimeType ?? "", body, e.response.headers?.find((h) => h.name.toLowerCase() === "content-disposition")?.value ?? "");
    const sets = [...(e.response.cookies ?? []).map((c) => c.name), ...(e.response.headers ?? []).filter((h) => h.name.toLowerCase() === "set-cookie").flatMap((h) => h.value.split("\n").map((v) => v.split("=")[0].trim()))];
    const response: Exchange["response"] = { status: e.response.status, kind, text: body, sets: [...new Set(sets)] };
    if (kind === "json") {
      try {
        response.json = JSON.parse(body) as Json;
      } catch {
        response.kind = "other";
      }
    }
    const location = e.response.status >= 300 && e.response.status < 400 ? e.response.redirectURL || e.response.headers?.find((h) => h.name.toLowerCase() === "location")?.value : "";
    const next = location ? new URL(location, url).href : "";
    if (redirect && redirect.to === url.href) {
      // The browser followed a redirect, and so will the tool: this answers the request that led here.
      redirect.exchange.response = { ...response, sets: [...new Set([...redirect.exchange.response.sets, ...response.sets])] };
      redirect = next ? { to: next, exchange: redirect.exchange } : null;
      continue;
    }
    const write = !/^(GET|HEAD|OPTIONS)$/.test(e.request.method);
    if (e.request.method === "OPTIONS" || (kind === "other" && !next && !write) || e.response.status <= 0) continue;
    // A write that sends or answers nothing readable is a beacon, unless it is a form.
    const sent = readBody(e.request.postData);
    if (write && kind === "other" && !next && (!sent || "text" in sent)) continue;
    const headers = (e.request.headers ?? []).filter((h) => !h.name.startsWith(":")).map((h) => [h.name.toLowerCase(), h.value] as [string, string]);
    const cookies = e.request.cookies?.length ? e.request.cookies.map((c) => [c.name, c.value] as [string, string]) : (headers.find(([n]) => n === "cookie")?.[1] ?? "").split(/;\s*/).filter(Boolean).map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)] as [string, string]);
    const exchange: Exchange = { number: exchanges.length + 1, method: e.request.method, url, headers, cookies, body: sent, response };
    exchanges.push(exchange);
    redirect = next ? { to: next, exchange } : null;
  }
  if (!exchanges.length) throw new PatchbayError(`No page or data requests to ${site} are in that recording.`);
  if (!exchanges.some((e) => e.response.text)) throw new PatchbayError("That recording has no page contents. Export it with the option that includes content.");
  return { site, exchanges, skipped };
}
