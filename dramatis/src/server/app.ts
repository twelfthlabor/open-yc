// The HTTP API. Its shape follows what I observed Audora doing: a book is opened by an unguessable id,
// the transcript and an HLS playlist are polled while they grow, each line is one MP3, and a heartbeat
// saves the listener's place.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { z } from "zod";
import { chapterPlaylist, Library, publicCast, toTranscript } from "../core/library.ts";
import { InputError, MIN_TEXT_CHARS } from "../core/ingest/text.ts";
import { MAX_FILE_BYTES, parseFile } from "../core/ingest/file.ts";
import { importLink } from "../core/ingest/link.ts";
import { joinSegments } from "../core/render.ts";
import type { SqliteStore } from "./store.ts";

const SESSION_COOKIE = "dramatis_session";
const YEAR_SECONDS = 60 * 60 * 24 * 365;
const LOGIN_TTL_MS = 15 * 60 * 1000;
const MAX_LOGIN_MAILS_PER_HOUR = 5;
const MAX_TEXT_CHARS = 8_000_000;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export interface Mailer {
  send(email: string, link: string): Promise<void>;
}

export function resendMailer(apiKey: string, from: string): Mailer {
  return {
    async send(email, link) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from, to: email, subject: "Your dramatis sign-in link", text: `Open this link to sign in. It works once and expires in 15 minutes.\n\n${link}\n` }),
      });
      if (!res.ok) throw new Error(`mail service returned ${res.status}`);
    },
  };
}

/** Without a mail service, the link goes to the terminal of whoever runs the server. */
export const consoleMailer: Mailer = {
  async send(email, link) {
    console.log(`\nSign-in link for ${email}:\n${link}\n`);
  },
};

export interface AppOptions {
  library: Library;
  store: SqliteStore;
  mailer?: Mailer;
  publicUrl?: string;
  /** Hostnames the server answers to. Blocks DNS rebinding against a server on localhost. */
  allowedHosts?: string[];
  staticDir?: string;
  fetchImpl?: typeof fetch;
}

interface Session {
  owner: string;
  email: string | null;
  sidHash: string;
}

export function createApp(options: AppOptions): Hono {
  const { library, store, mailer = consoleMailer, staticDir, fetchImpl = fetch } = options;
  const allowed = new Set(options.allowedHosts ?? ["localhost", "127.0.0.1", "[::1]"]);
  const app = new Hono();
  const mailLog = new Map<string, number[]>();

  app.use("*", async (c, next) => {
    const host = (c.req.header("host") ?? "localhost").replace(/:\d+$/, "");
    if (!allowed.has(host)) return c.json({ error: "This server does not answer to that hostname." }, 403);
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const origin = c.req.header("origin");
      if (origin && new URL(origin).hostname !== host) return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
  });

  app.onError((error, c) => {
    if (error instanceof InputError) return c.json({ error: error.message }, 400);
    console.error(error);
    return c.json({ error: "Something went wrong on the server. Try again." }, 500);
  });

  const secure = () => (options.publicUrl ?? "").startsWith("https://");
  const session = (c: Context): Session => {
    const sid = getCookie(c, SESSION_COOKIE);
    if (sid) {
      const row = store.db.prepare("SELECT owner, email, sid_hash AS sidHash FROM sessions WHERE sid_hash = ?").get(sha(sid)) as Session | undefined;
      if (row) return row;
    }
    const fresh = randomBytes(32).toString("base64url");
    const owner = `anon:${randomBytes(12).toString("hex")}`;
    store.db.prepare("INSERT INTO sessions (sid_hash, owner, email, created_at) VALUES (?, ?, NULL, ?)").run(sha(fresh), owner, Date.now());
    setCookie(c, SESSION_COOKIE, fresh, { httpOnly: true, sameSite: "Lax", secure: secure(), path: "/", maxAge: YEAR_SECONDS });
    return { owner, email: null, sidHash: sha(fresh) };
  };

  // ---- Adding a book ----

  app.post("/api/books", bodyLimit({ maxSize: MAX_FILE_BYTES + 1024 * 1024, onError: (c) => c.json({ error: "That file is over the 15 MB limit." }, 413) }), async (c) => {
    const { owner } = session(c);
    const type = c.req.header("content-type") ?? "";
    let book;
    if (type.includes("multipart/form-data")) {
      const form = await c.req.parseBody();
      const file = form.file;
      if (!(file instanceof File)) throw new InputError("Choose a file to upload.");
      book = await library.add(owner, await parseFile(file.name, new Uint8Array(await file.arrayBuffer())));
    } else {
      const parsed = z.object({ text: z.string().optional(), title: z.string().max(200).optional(), url: z.string().max(2000).optional() }).safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) throw new InputError("Send a link, a file or some text.");
      if (parsed.data.url) book = await library.add(owner, await importLink(parsed.data.url, fetchImpl));
      else if (parsed.data.text) {
        if (parsed.data.text.length > MAX_TEXT_CHARS) throw new InputError("That text is too long. Upload it as a file instead.");
        book = await library.addText(owner, parsed.data.text, parsed.data.title);
      } else throw new InputError(`Add at least ${MIN_TEXT_CHARS} characters of story.`);
    }
    return c.json({ id: book.id }, 201);
  });

  // ---- Library ----

  app.get("/api/books", async (c) => c.json({ books: await library.entries(session(c).owner) }));

  app.get("/api/books/:id", async (c) => {
    const { owner } = session(c);
    const id = c.req.param("id");
    const entry = c.req.query("poll") ? await library.peek(owner, id) : await library.open(owner, id);
    return entry ? c.json(entry) : c.json({ error: "That book is not here." }, 404);
  });

  app.delete("/api/books/:id", async (c) => {
    const removed = await library.remove(session(c).owner, c.req.param("id"));
    return removed ? c.json({ ok: true }) : c.json({ error: "That book is not here." }, 404);
  });

  // ---- Listening ----

  const requireBook = async (c: Context) => store.getBook(c.req.param("id") ?? "");

  app.get("/api/listen/:id/transcript.json", async (c) => {
    if (!(await requireBook(c))) return c.json({ error: "That book is not here." }, 404);
    const chapter = Number(c.req.query("chapter") ?? 1);
    return c.json(toTranscript(await store.chapterLines(c.req.param("id"), chapter)));
  });

  app.get("/api/listen/:id/chapter/:chapter/playlist.m3u8", async (c) => {
    if (!(await requireBook(c))) return c.text("Not found", 404);
    const lines = await store.chapterLines(c.req.param("id"), Number(c.req.param("chapter")));
    if (!lines.length) return c.text("Not found", 404);
    c.header("content-type", "application/vnd.apple.mpegurl");
    c.header("cache-control", "no-store");
    return c.body(chapterPlaylist(lines, (l) => `../../seg/${String(l.chapter).padStart(4, "0")}/${String(l.seq).padStart(5, "0")}.mp3`));
  });

  app.get("/api/listen/:id/seg/:chapter/:file", async (c) => {
    const seq = Number(c.req.param("file").replace(/\.mp3$/, ""));
    const bytes = Number.isInteger(seq) ? await store.segment(c.req.param("id"), seq) : null;
    if (!bytes) return c.json({ error: "That line has not been generated yet." }, 404);
    // A line is recorded again when its speaker is corrected, so browsers check before reusing it.
    const etag = `"${createHash("sha256").update(bytes).digest("base64url")}"`;
    c.header("etag", etag);
    c.header("cache-control", "private, no-cache");
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
    c.header("content-type", "audio/mpeg");
    return c.body(bytes as never);
  });

  app.get("/api/listen/:id/chapter/:chapter/download.mp3", async (c) => {
    const book = await requireBook(c);
    if (!book) return c.text("Not found", 404);
    const chapter = Number(c.req.param("chapter"));
    const lines = await store.chapterLines(book.id, chapter);
    if (!lines.length || lines.some((l) => !l.ready)) return c.json({ error: "This chapter is still being generated." }, 409);
    const parts = await Promise.all(lines.map((l) => store.segment(book.id, l.seq)));
    const safe = `${book.title} ${chapter}`.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "chapter";
    c.header("content-type", "audio/mpeg");
    c.header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(`${safe}.mp3`)}`);
    return c.body(joinSegments(parts.filter((p): p is Uint8Array => Boolean(p))) as never);
  });

  app.post("/api/playback/heartbeat", async (c) => {
    const body = z.object({ bookId: z.string().max(64), chapter: z.number().int().min(1), positionMs: z.number().min(0), lastVoice: z.string().max(80), seq: z.number().int().min(0) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "Bad heartbeat." }, 400);
    await library.heartbeat(session(c).owner, body.data.bookId, body.data.chapter, body.data.positionMs, body.data.lastVoice, body.data.seq);
    return c.json({ ok: true });
  });

  app.get("/api/books/:id/cast", async (c) => {
    const book = await requireBook(c);
    return book ? c.json({ cast: publicCast(book.cast) }) : c.json({ error: "That book is not here." }, 404);
  });

  // ---- Accounts ----

  app.get("/api/me", (c) => {
    const { email } = session(c);
    return c.json({ email, mode: "server" });
  });

  app.post("/api/auth/email", async (c) => {
    const parsed = z.object({ email: z.string().email().max(254) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new InputError("Enter a valid email address.");
    const email = parsed.data.email.toLowerCase();
    const { sidHash } = session(c);
    const now = Date.now();
    const recent = (mailLog.get(email) ?? []).filter((t) => now - t < 60 * 60 * 1000);
    if (recent.length >= MAX_LOGIN_MAILS_PER_HOUR) return c.json({ error: "Too many sign-in emails for that address. Try again in an hour." }, 429);
    mailLog.set(email, [...recent, now]);
    const token = randomBytes(32).toString("base64url");
    store.db.prepare("DELETE FROM login_tokens WHERE expires_at < ?").run(now);
    store.db.prepare("INSERT INTO login_tokens (token_hash, email, sid_hash, expires_at) VALUES (?, ?, ?, ?)").run(sha(token), email, sidHash, now + LOGIN_TTL_MS);
    const base = options.publicUrl ?? new URL(c.req.url).origin;
    await mailer.send(email, `${base}/api/auth/verify?token=${encodeURIComponent(token)}`);
    return c.json({ ok: true });
  });

  app.get("/api/auth/verify", async (c) => {
    const token = c.req.query("token") ?? "";
    const row = store.db.prepare("SELECT email, sid_hash, expires_at FROM login_tokens WHERE token_hash = ?").get(sha(token)) as { email: string; sid_hash: string; expires_at: number } | undefined;
    store.db.prepare("DELETE FROM login_tokens WHERE token_hash = ?").run(sha(token));
    if (!row || row.expires_at < Date.now()) return c.redirect("/login?error=expired");
    const before = session(c);
    const owner = `user:${sha(row.email).slice(0, 32)}`;
    // Only the browser that asked for the link brings its books along, and only from before it signed in.
    // Otherwise a link sent by someone else would move your library into their account.
    if (!before.email && before.sidHash === row.sid_hash) await store.transferOwner(before.owner, owner);
    const sid = randomBytes(32).toString("base64url");
    store.db.prepare("INSERT INTO sessions (sid_hash, owner, email, created_at) VALUES (?, ?, ?, ?)").run(sha(sid), owner, row.email, Date.now());
    const old = getCookie(c, SESSION_COOKIE);
    if (old) store.db.prepare("DELETE FROM sessions WHERE sid_hash = ?").run(sha(old));
    setCookie(c, SESSION_COOKIE, sid, { httpOnly: true, sameSite: "Lax", secure: secure(), path: "/", maxAge: YEAR_SECONDS });
    return c.redirect("/library");
  });

  app.post("/api/auth/logout", (c) => {
    const sid = getCookie(c, SESSION_COOKIE);
    if (sid) store.db.prepare("DELETE FROM sessions WHERE sid_hash = ?").run(sha(sid));
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  // ---- The web app ----

  app.all("/api/*", (c) => c.json({ error: "No such endpoint." }, 404));

  if (staticDir) {
    const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".mp3": "audio/mpeg", ".json": "application/json", ".wasm": "application/wasm", ".ico": "image/x-icon", ".mjs": "text/javascript; charset=utf-8" };
    const root = normalize(staticDir + sep);
    app.get("*", (c) => {
      const path = normalize(join(root, decodeURIComponent(new URL(c.req.url).pathname)));
      const inside = path.startsWith(root);
      const file = inside && existsSync(path) && statSync(path).isFile() ? path : join(root, "index.html");
      if (!existsSync(file)) return c.text("The web app has not been built. Run npm run build.", 503);
      c.header("content-type", types[extname(file)] ?? "application/octet-stream");
      if (file.includes(`${sep}assets${sep}`)) c.header("cache-control", "public, max-age=31536000, immutable");
      return c.body(readFileSync(file) as never);
    });
  }
  return app;
}
