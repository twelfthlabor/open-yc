// Reads a story from a link on one of the sites Audora accepts. Only these hosts are ever fetched, each
// redirect is checked again, and a site's refusal is reported instead of being worked around.
import { Readability } from "@mozilla/readability";
import type { ParsedBook } from "../types.ts";
import { InputError, MIN_TEXT_CHARS, splitChapters, toParagraphs } from "./text.ts";
import { elementToParagraphs, htmlToParagraphs, parseDocument } from "./html.ts";

const MAX_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_WATTPAD_PARTS = 100;
const WATTPAD_REQUESTS_AT_ONCE = 4;
const USER_AGENT = "dramatis/0.1 (open-source audiobook maker; https://github.com/twelfthlabor/open-yc)";

export type Site = "wattpad" | "ao3" | "reddit" | "medium" | "substack";

export function siteFor(url: URL): Site | null {
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || (url.port && url.port !== "443" && url.port !== "80")) return null;
  const host = url.hostname.toLowerCase();
  const is = (domain: string) => host === domain || host.endsWith(`.${domain}`);
  if (is("wattpad.com")) return "wattpad";
  if (is("archiveofourown.org")) return "ao3";
  if (is("reddit.com")) return "reddit";
  if (is("medium.com")) return "medium";
  if (is("substack.com")) return "substack";
  return null;
}

export function parseStoryUrl(raw: string): { url: URL; site: Site } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new InputError("That does not look like a link. It should start with https://");
  }
  const site = siteFor(url);
  if (!site) throw new InputError("Links work from Wattpad, AO3, Reddit, Medium and Substack. For anything else, paste the text or upload a file.");
  url.protocol = "https:";
  return { url, site };
}

type Fetch = typeof fetch;

async function get(start: URL, fetchImpl: Fetch, accept: string): Promise<{ status: number; body: string; url: URL }> {
  let url = start;
  for (let hop = 0; hop < 5; hop++) {
    let res: Response;
    try {
      res = await fetchImpl(url.href, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { "user-agent": USER_AGENT, accept } });
    } catch {
      throw new InputError(`${url.hostname} did not respond. Try again, or paste the text instead.`);
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) break;
      const next = new URL(location, url);
      if (!siteFor(next)) throw new InputError("That link redirects to a site that is not supported. Paste the text instead.");
      url = next;
      continue;
    }
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_BYTES) throw new InputError("That page is too large to read.");
    const body = await res.text();
    if (body.length > MAX_BYTES) throw new InputError("That page is too large to read.");
    return { status: res.status, body, url };
  }
  throw new InputError("That link redirects too many times.");
}

function refused(site: string, status: number): InputError {
  if (status === 404) return new InputError(`${site} says that story does not exist. Check the link.`);
  if (status === 401 || status === 403 || status === 429) return new InputError(`${site} refused this request (status ${status}). Open the story yourself and paste the text instead.`);
  return new InputError(`${site} returned an error (status ${status}). Try again, or paste the text instead.`);
}

export async function importLink(raw: string, fetchImpl: Fetch = fetch): Promise<ParsedBook> {
  const { url, site } = parseStoryUrl(raw);
  const book = site === "reddit" ? await reddit(url, fetchImpl) : site === "ao3" ? await ao3(url, fetchImpl) : site === "wattpad" ? await wattpad(url, fetchImpl) : await article(url, fetchImpl, site === "medium" ? "Medium" : "Substack");
  const chars = book.chapters.flatMap((c) => c.paragraphs).join(" ").length;
  if (chars < MIN_TEXT_CHARS) throw new InputError("Too little story text came back from that link. It may be behind a login or paywall. Paste the text instead.");
  return { ...book, source: url.href };
}

async function reddit(url: URL, fetchImpl: Fetch): Promise<ParsedBook> {
  if (!/\/comments\//.test(url.pathname)) throw new InputError("Use a link to a Reddit post, one with /comments/ in it.");
  const json = new URL(url.href);
  json.hostname = "www.reddit.com";
  json.pathname = `${json.pathname.replace(/\/$/, "")}.json`;
  json.search = "?raw_json=1";
  const res = await get(json, fetchImpl, "application/json");
  if (res.status !== 200) throw refused("Reddit", res.status);
  let post: { title?: string; author?: string; selftext?: string } | undefined;
  try {
    post = (JSON.parse(res.body) as { data: { children: { data: typeof post }[] } }[])[0].data.children[0].data;
  } catch {
    throw new InputError("Reddit returned something unexpected. Paste the text instead.");
  }
  if (!post?.selftext) throw new InputError("That Reddit post has no text.");
  const title = post.title ?? "Reddit story";
  return { title, author: post.author ? `u/${post.author}` : "", source: url.href, chapters: splitChapters([title, ...toParagraphs(post.selftext)]) };
}

async function ao3(url: URL, fetchImpl: Fetch): Promise<ParsedBook> {
  const id = url.pathname.match(/\/works\/(\d+)/)?.[1];
  if (!id) throw new InputError("Use a link to an AO3 work, one with /works/ in it.");
  const res = await get(new URL(`https://archiveofourown.org/works/${id}?view_full_work=true`), fetchImpl, "text/html");
  if (res.url.pathname.startsWith("/users/login")) throw new InputError("That AO3 work is only for signed-in readers. Paste the text instead.");
  // AO3 turns away requests it takes for automated. Its own download button is the way around that.
  if (res.status === 418 || res.status === 403 || res.status === 429 || res.status === 525) throw new InputError("AO3 refused this request. On the work's page, choose Download, then EPUB, and upload that file here.");
  if (res.status !== 200) throw refused("AO3", res.status);
  const doc = parseDocument(res.body);
  if (doc.querySelector("p.caution, .caution.notice") || /This work could have adult content/i.test(res.body)) throw new InputError("AO3 asks readers to confirm before showing this work. Open it, confirm, and paste the text instead.");
  const title = doc.querySelector("h2.title")?.textContent?.trim() ?? "AO3 story";
  const author = doc.querySelector('a[rel="author"]')?.textContent?.trim() ?? "";
  const chapterEls = Array.from(doc.querySelectorAll("#chapters > .chapter"));
  const chapters: ParsedBook["chapters"] = [];
  for (const [i, el] of chapterEls.entries()) {
    const heading = el.querySelector("h3.title")?.textContent?.replace(/\s+/g, " ").trim() || `Chapter ${i + 1}`;
    const body = el.querySelector(".userstuff");
    if (!body) continue;
    const paragraphs = elementToParagraphs(body).filter((p) => p !== "Chapter Text");
    chapters.push({ title: heading, paragraphs: [heading, ...paragraphs] });
  }
  if (!chapters.length) {
    const body = doc.querySelector("#chapters .userstuff") ?? doc.querySelector("#chapters");
    if (!body) throw new InputError("No story text was found on that AO3 page. Paste the text instead.");
    return { title, author, source: url.href, chapters: splitChapters([title, ...elementToParagraphs(body)]) };
  }
  return { title, author, source: url.href, chapters };
}

/** Wattpad's public endpoints list a story's parts and serve each part's text, with no login. */
async function wattpad(url: URL, fetchImpl: Fetch): Promise<ParsedBook> {
  const storyId = url.pathname.match(/\/story\/(\d+)/)?.[1];
  const partId = url.pathname.match(/^\/(\d+)/)?.[1];
  if (!storyId && !partId) throw new InputError("Use a link to a Wattpad story or chapter.");
  let id = storyId;
  if (!id) {
    const part = await get(new URL(`https://www.wattpad.com/api/v3/story_parts/${partId}?fields=groupId`), fetchImpl, "application/json");
    if (part.status !== 200) throw refused("Wattpad", part.status);
    id = String((JSON.parse(part.body) as { groupId?: number | string }).groupId ?? "");
    if (!id) throw new InputError("Wattpad did not say which story that chapter belongs to. Paste the text instead.");
  }
  const res = await get(new URL(`https://www.wattpad.com/api/v3/stories/${id}?fields=title,user(name),parts(id,title)`), fetchImpl, "application/json");
  if (res.status !== 200) throw refused("Wattpad", res.status);
  const story = JSON.parse(res.body) as { title?: string; user?: { name?: string }; parts?: { id: number; title: string }[] };
  const parts = (story.parts ?? []).slice(0, MAX_WATTPAD_PARTS);
  if (!parts.length) throw new InputError("That Wattpad story has no chapters to read.");
  const chapters: ParsedBook["chapters"] = new Array(parts.length);
  let next = 0;
  const worker = async () => {
    while (next < parts.length) {
      const i = next++;
      const text = await get(new URL(`https://www.wattpad.com/apiv2/?m=storytext&id=${parts[i].id}&page=1`), fetchImpl, "text/html");
      if (text.status !== 200) throw refused("Wattpad", text.status);
      const paragraphs = htmlToParagraphs(text.body);
      chapters[i] = { title: parts[i].title, paragraphs: [parts[i].title, ...paragraphs] };
    }
  };
  await Promise.all(Array.from({ length: WATTPAD_REQUESTS_AT_ONCE }, worker));
  const title = story.title ?? "Wattpad story";
  return { title, author: story.user?.name ?? "", source: url.href, chapters };
}

async function article(url: URL, fetchImpl: Fetch, siteName: string): Promise<ParsedBook> {
  const res = await get(url, fetchImpl, "text/html");
  if (res.status !== 200) throw refused(siteName, res.status);
  const doc = parseDocument(res.body);
  const parsed = new Readability(doc as never, { charThreshold: 100 }).parse();
  if (!parsed?.content) throw new InputError(`No story text was found on that ${siteName} page. Paste the text instead.`);
  const body = parseDocument(`<html><body>${parsed.content}</body></html>`).querySelector("body");
  const title = parsed.title?.trim() || `${siteName} story`;
  return { title, author: parsed.byline?.trim() ?? "", source: url.href, chapters: splitChapters([title, ...(body ? elementToParagraphs(body) : [])]) };
}
