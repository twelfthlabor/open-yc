import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { Library } from "../src/core/library.ts";
import { Generator } from "../src/core/generator.ts";
import { createApp, type Mailer } from "../src/server/app.ts";
import { SqliteStore } from "../src/server/store.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/audora-observed.json", import.meta.url), "utf8")) as { text: string };

function setup() {
  const store = new SqliteStore(":memory:");
  const generator = new Generator(store, { render: async (text) => ({ mp3: new Uint8Array([0xff, 0xfb, text.length]), durationMs: 1000, words: [{ text, startMs: 0, endMs: 1000 }] }) });
  const library = new Library(store, generator);
  const mails: { email: string; link: string }[] = [];
  const mailer: Mailer = { send: async (email, link) => { mails.push({ email, link }); } };
  const app = createApp({ library, store, mailer, publicUrl: "http://localhost" });
  return { app, store, generator, library, mails };
}

class Browser {
  cookie = "";
  private app: ReturnType<typeof setup>["app"];
  constructor(app: ReturnType<typeof setup>["app"]) {
    this.app = app;
  }
  async fetch(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (this.cookie) headers.set("cookie", this.cookie);
    headers.set("host", "localhost");
    const res = await this.app.request(path, { ...init, headers });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = /Max-Age=0/i.test(set) ? "" : set.split(";")[0];
    return res;
  }
  json(path: string, body: unknown, method = "POST") {
    return this.fetch(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  }
}

describe("the flow I observed on Audora", () => {
  let ctx: ReturnType<typeof setup>;
  let browser: Browser;
  let id: string;

  beforeEach(async () => {
    ctx = setup();
    browser = new Browser(ctx.app);
    const res = await browser.json("/api/books", { text: fixture.text });
    expect(res.status).toBe(201);
    id = (await res.json() as { id: string }).id;
  });

  it("gives a book a 32-character id and takes its title from the text", async () => {
    expect(id).toMatch(/^[a-z0-9]{32}$/);
    const book = await (await browser.fetch(`/api/books/${id}`)).json() as { title: string; relation: string };
    expect(book.title).toBe("The Lighthouse Keeper's Daughter");
    expect(book.relation).toBe("yours");
  });

  it("serves the same script Audora produced", async () => {
    const t = await (await browser.fetch(`/api/listen/${id}/transcript.json?chapter=1`)).json() as { lines: { character: string; text: string; isSpoken: boolean }[] };
    expect(t.lines.find((l) => l.text === "Somebody did.")?.character).toBe("Mr. Crane");
    expect(t.lines.find((l) => l.text === "No, Marta. Not this time.")?.character).toBe("Old Tobias");
    expect(t.lines.find((l) => l.text === "he said.")?.isSpoken).toBe(false);
  });

  it("grows the playlist, serves each line as an MP3, and closes it", async () => {
    await ctx.generator.idle();
    const playlist = await (await browser.fetch(`/api/listen/${id}/chapter/1/playlist.m3u8`)).text();
    expect(playlist).toContain("#EXT-X-ENDLIST");
    const seg = playlist.split("\n").find((l) => l.endsWith(".mp3"))!;
    expect(seg).toBe("../../seg/0001/00000.mp3");
    const audio = await browser.fetch(`/api/listen/${id}/seg/0001/00000.mp3`);
    expect(audio.headers.get("content-type")).toBe("audio/mpeg");
    expect(new Uint8Array(await audio.arrayBuffer())[0]).toBe(0xff);
  });

  it("downloads a finished chapter, and refuses one still generating", async () => {
    const early = await browser.fetch(`/api/listen/${id}/chapter/1/download.mp3`);
    await ctx.generator.idle();
    const done = await browser.fetch(`/api/listen/${id}/chapter/1/download.mp3`);
    expect([409, 200]).toContain(early.status);
    expect(done.status).toBe(200);
    expect(done.headers.get("content-disposition")).toContain("attachment");
  });

  it("saves your place through the heartbeat and shows it in the library", async () => {
    await browser.json("/api/playback/heartbeat", { bookId: id, chapter: 1, positionMs: 12000, lastVoice: "Marta", seq: 5 });
    const { books } = await (await browser.fetch("/api/books")).json() as { books: { id: string; progress: { positionMs: number; lastVoice: string } }[] };
    expect(books[0].id).toBe(id);
    expect(books[0].progress).toMatchObject({ positionMs: 12000, lastVoice: "Marta" });
  });

  it("keeps one anonymous library separate from another", async () => {
    const stranger = new Browser(ctx.app);
    const { books } = await (await stranger.fetch("/api/books")).json() as { books: unknown[] };
    expect(books).toEqual([]);
  });

  it("shares by link, and a stranger cannot delete the original", async () => {
    const friend = new Browser(ctx.app);
    const opened = await (await friend.fetch(`/api/books/${id}`)).json() as { relation: string };
    expect(opened.relation).toBe("shared");
    await friend.fetch(`/api/books/${id}`, { method: "DELETE" });
    expect((await ctx.store.getBook(id))).not.toBeNull();
    await browser.fetch(`/api/books/${id}`, { method: "DELETE" });
    expect(await ctx.store.getBook(id)).toBeNull();
  });

  it("lets a browser keep a line's audio only until the line is recorded again", async () => {
    await ctx.generator.idle();
    const path = `/api/listen/${id}/seg/0001/00000.mp3`;
    const first = await browser.fetch(path);
    const etag = first.headers.get("etag")!;
    expect(first.headers.get("cache-control")).toContain("no-cache");
    expect((await browser.fetch(path, { headers: { "if-none-match": etag } })).status).toBe(304);
    ctx.store.db.prepare("UPDATE segments SET mp3 = ? WHERE book = ? AND seq = 0").run(new Uint8Array([0xff, 0xfb, 1, 2]), id);
    expect((await browser.fetch(path, { headers: { "if-none-match": etag } })).status).toBe(200);
  });

  it("removes a deleted book's lines and audio", async () => {
    await ctx.generator.idle();
    await browser.fetch(`/api/books/${id}`, { method: "DELETE" });
    expect((await browser.fetch(`/api/listen/${id}/seg/0001/00000.mp3`)).status).toBe(404);
    expect((await browser.fetch(`/api/listen/${id}/transcript.json`)).status).toBe(404);
  });

  it("resumes unfinished books after a restart", async () => {
    await ctx.generator.idle();
    const again = new Generator(ctx.store, { render: async () => ({ mp3: new Uint8Array([1]), durationMs: 1, words: [] }) });
    await again.resume();
    await again.idle();
    expect((await ctx.store.getBook(id))?.status).toBe("ready");
  });
});

describe("adding books", () => {
  it("refuses too little text with Audora's 200-character rule", async () => {
    const { app } = setup();
    const res = await new Browser(app).json("/api/books", { text: "Too short." });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toMatch(/200 characters/);
  });

  it("accepts a file upload", async () => {
    const { app } = setup();
    const form = new FormData();
    form.set("file", new File([fixture.text], "my-story.txt", { type: "text/plain" }));
    const res = await new Browser(app).fetch("/api/books", { method: "POST", body: form });
    expect(res.status).toBe(201);
  });

  it("gives a useful error for a bad file", async () => {
    const { app } = setup();
    const form = new FormData();
    form.set("file", new File([zipSync({ "a.txt": strToU8("x") }) as BlobPart], "broken.epub"));
    const res = await new Browser(app).fetch("/api/books", { method: "POST", body: form });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toMatch(/container/);
  });

  it("refuses a link to an unsupported site", async () => {
    const { app } = setup();
    const res = await new Browser(app).json("/api/books", { url: "http://169.254.169.254/latest/meta-data" });
    expect(res.status).toBe(400);
  });

  it("rejects a malformed request", async () => {
    const { app } = setup();
    const res = await new Browser(app).fetch("/api/books", { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
    expect(res.status).toBe(400);
  });
});

describe("accounts", () => {
  async function signIn(ctx: ReturnType<typeof setup>, browser: Browser, email = "reader@example.com") {
    expect((await browser.json("/api/auth/email", { email })).status).toBe(200);
    const link = new URL(ctx.mails.at(-1)!.link);
    return browser.fetch(link.pathname + link.search);
  }

  it("signs in with an emailed link and keeps books made before signing in", async () => {
    const ctx = setup();
    const browser = new Browser(ctx.app);
    const { id } = await (await browser.json("/api/books", { text: fixture.text })).json() as { id: string };
    const res = await signIn(ctx, browser);
    expect(res.status).toBe(302);
    expect(await (await browser.fetch("/api/me")).json()).toMatchObject({ email: "reader@example.com" });
    const { books } = await (await browser.fetch("/api/books")).json() as { books: { id: string }[] };
    expect(books.map((b) => b.id)).toEqual([id]);
  });

  it("does not hand over your books when you open someone else's sign-in link", async () => {
    const ctx = setup();
    const attacker = new Browser(ctx.app);
    const sentLink = async () => {
      await attacker.json("/api/auth/email", { email: "attacker@example.com" });
      const url = new URL(ctx.mails.at(-1)!.link);
      return url.pathname + url.search;
    };
    const anonymous = new Browser(ctx.app);
    const a = await (await anonymous.json("/api/books", { text: fixture.text })).json() as { id: string };
    const signedIn = new Browser(ctx.app);
    const b = await (await signedIn.json("/api/books", { text: fixture.text })).json() as { id: string };
    await signIn(ctx, signedIn, "victim@example.com");
    const owner = (await ctx.store.getBook(b.id))!.owner;

    await anonymous.fetch(await sentLink());
    await signedIn.fetch(await sentLink());
    expect((await ctx.store.getBook(a.id))!.owner).toMatch(/^anon:/);
    expect((await ctx.store.getBook(b.id))!.owner).toBe(owner);
  });

  it("keeps books added between a first visit's sign-in request and opening the link", async () => {
    const ctx = setup();
    const browser = new Browser(ctx.app);
    await browser.json("/api/auth/email", { email: "new@example.com" });
    const { id } = await (await browser.json("/api/books", { text: fixture.text })).json() as { id: string };
    const link = new URL(ctx.mails[0].link);
    await browser.fetch(link.pathname + link.search);
    expect((await ctx.store.getBook(id))!.owner).toMatch(/^user:/);
  });

  it("brings your library to a second device", async () => {
    const ctx = setup();
    const phone = new Browser(ctx.app);
    const { id } = await (await phone.json("/api/books", { text: fixture.text })).json() as { id: string };
    await signIn(ctx, phone);
    const laptop = new Browser(ctx.app);
    await signIn(ctx, laptop);
    const { books } = await (await laptop.fetch("/api/books")).json() as { books: { id: string }[] };
    expect(books.map((b) => b.id)).toEqual([id]);
  });

  it("uses a link once only", async () => {
    const ctx = setup();
    const browser = new Browser(ctx.app);
    await browser.json("/api/auth/email", { email: "a@example.com" });
    const link = new URL(ctx.mails[0].link);
    await browser.fetch(link.pathname + link.search);
    const other = new Browser(ctx.app);
    const again = await other.fetch(link.pathname + link.search);
    expect(again.headers.get("location")).toContain("error=expired");
    expect(await (await other.fetch("/api/me")).json()).toMatchObject({ email: null });
  });

  it("does not store login tokens or session ids in the clear", async () => {
    const ctx = setup();
    const browser = new Browser(ctx.app);
    await browser.json("/api/auth/email", { email: "a@example.com" });
    const token = new URL(ctx.mails[0].link).searchParams.get("token")!;
    const row = ctx.store.db.prepare("SELECT token_hash FROM login_tokens").get() as { token_hash: string };
    expect(row.token_hash).not.toBe(token);
    const sid = browser.cookie.split("=")[1];
    expect(ctx.store.db.prepare("SELECT 1 FROM sessions WHERE sid_hash = ?").get(sid)).toBeUndefined();
  });

  it("limits sign-in emails per address", async () => {
    const ctx = setup();
    const browser = new Browser(ctx.app);
    let last = 200;
    for (let i = 0; i < 7; i++) last = (await browser.json("/api/auth/email", { email: "a@example.com" })).status;
    expect(last).toBe(429);
  });

  it("signs out", async () => {
    const ctx = setup();
    const browser = new Browser(ctx.app);
    await signIn(ctx, browser);
    await browser.fetch("/api/auth/logout", { method: "POST" });
    expect(await (await browser.fetch("/api/me")).json()).toMatchObject({ email: null });
  });
});

describe("protection", () => {
  it("refuses cross-site writes", async () => {
    const { app } = setup();
    const res = await app.request("/api/books", { method: "POST", headers: { host: "localhost", origin: "https://evil.example", "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(403);
  });

  it("refuses unknown hostnames, which blocks DNS rebinding", async () => {
    const { app } = setup();
    const res = await app.request("/api/books", { headers: { host: "evil.example" } });
    expect(res.status).toBe(403);
  });

  it("marks the session cookie HttpOnly and SameSite", async () => {
    const { app } = setup();
    const res = await app.request("/api/me", { headers: { host: "localhost" } });
    expect(res.headers.get("set-cookie")).toMatch(/HttpOnly/);
    expect(res.headers.get("set-cookie")).toMatch(/SameSite=Lax/);
  });

  it("returns 404 for an unknown API path, not the web app", async () => {
    const { app } = setup();
    expect((await app.request("/api/nope", { headers: { host: "localhost" } })).status).toBe(404);
  });

  it("does not serve files outside the web app's folder", async () => {
    const { store, library } = setup();
    const app = createApp({ library, store, staticDir: new URL("./fixtures/", import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1") });
    const res = await app.request("/..%2f..%2fpackage.json", { headers: { host: "localhost" } });
    expect(await res.text()).not.toContain('"dramatis"');
  });
});
