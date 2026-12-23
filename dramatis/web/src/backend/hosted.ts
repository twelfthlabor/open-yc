// The hosted app: the same library and generator as the server, running in the visitor's browser.
// Only link imports touch a server, because browsers cannot read other sites directly.
import { Generator } from "../../../src/core/generator.ts";
import { Library, toTranscript } from "../../../src/core/library.ts";
import { parseFile } from "../../../src/core/ingest/file.ts";
import { InputError } from "../../../src/core/ingest/text.ts";
import { anthropicProvider } from "../../../src/core/cast/llm.ts";
import { joinSegments, type LineRenderer } from "../../../src/core/render.ts";
import type { LibraryEntry, ParsedBook, RenderedLine } from "../../../src/core/types.ts";
import { ApiError, type Backend, type EngineStatus, type Heartbeat } from "./api.ts";
import { IdbStore } from "./idb.ts";
import type { Outbound } from "./speech.worker.ts";

const OWNER = "browser";
const KEY_STORAGE = "dramatis.anthropicKey";

class WorkerRenderer implements LineRenderer {
  status: EngineStatus = { state: "idle" };
  private worker: Worker | null = null;
  private device = "";
  private nextId = 1;
  private waiting = new Map<number, { resolve: (r: RenderedLine) => void; reject: (e: Error) => void }>();
  private listeners = new Set<() => void>();

  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private set(status: EngineStatus) {
    this.status = status;
    for (const l of this.listeners) l();
  }
  private start(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL("./speech.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (event: MessageEvent<Outbound>) => {
      const m = event.data;
      if (m.type === "progress") this.set({ state: "loading", percent: m.percent, megabytes: m.megabytes });
      else if (m.type === "ready") this.set({ state: "ready", device: (this.device = m.device) });
      else {
        const pending = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        if (m.type === "done") {
          // One bad line is not a broken model.
          if (this.status.state === "failed") this.set({ state: "ready", device: this.device });
          pending?.resolve({ mp3: m.mp3, durationMs: m.durationMs, words: m.words });
        } else {
          this.set({ state: "failed", message: m.message });
          pending?.reject(new Error(m.message));
        }
      }
    };
    worker.onerror = (event) => {
      this.set({ state: "failed", message: event.message || "The speech model could not start in this browser." });
      for (const p of this.waiting.values()) p.reject(new Error("worker failed"));
      this.waiting.clear();
      this.worker = null;
    };
    this.worker = worker;
    return worker;
  }
  render(text: string, voice: string, speed: number): Promise<RenderedLine> {
    if (this.status.state === "idle") this.set({ state: "loading", percent: 0, megabytes: 0 });
    const worker = this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      worker.postMessage({ id, text, voice, speed });
    });
  }
}

export class HostedBackend implements Backend {
  readonly mode = "hosted" as const;
  private store = new IdbStore();
  private renderer = new WorkerRenderer();
  private generator = new Generator(this.store, this.renderer);
  private lib = new Library(this.store, this.generator, this.provider());
  private urls = new Map<string, string>();

  constructor() {
    void this.generator.resume();
    void navigator.storage?.persist?.();
  }

  private provider() {
    let key: string | null = null;
    try {
      key = localStorage.getItem(KEY_STORAGE);
    } catch {
      /* Storage may be blocked. */
    }
    return key ? anthropicProvider({ apiKey: key, browser: true }) : null;
  }

  /** Keeps an API key in this browser only, for better speaker detection. */
  setAnthropicKey(key: string | null): void {
    try {
      if (key) localStorage.setItem(KEY_STORAGE, key);
      else localStorage.removeItem(KEY_STORAGE);
    } catch {
      /* Storage may be blocked; the key then lasts for this page only. */
    }
    this.lib.setProvider(key ? anthropicProvider({ apiKey: key, browser: true }) : null);
  }

  hasAnthropicKey(): boolean {
    try {
      return Boolean(localStorage.getItem(KEY_STORAGE));
    } catch {
      return false;
    }
  }

  async me() {
    return { email: null };
  }
  private guard<T>(work: Promise<T>): Promise<T> {
    return work.catch((error: unknown) => {
      throw error instanceof InputError ? new ApiError(error.message) : error;
    });
  }
  async addText(text: string) {
    return (await this.guard(this.lib.addText(OWNER, text))).id;
  }
  async addFile(file: File) {
    const { GlobalWorkerOptions } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    GlobalWorkerOptions.workerSrc = (await import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url")).default;
    const parsed = await this.guard(parseFile(file.name, new Uint8Array(await file.arrayBuffer())));
    return (await this.lib.add(OWNER, parsed)).id;
  }
  async addLink(url: string) {
    const res = await fetch("/api/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url }) });
    const body = (await res.json().catch(() => ({ error: "The link service did not respond. Paste the text instead." }))) as ParsedBook & { error?: string };
    if (!res.ok || body.error) throw new ApiError(body.error ?? "That link could not be read. Paste the text instead.");
    return (await this.lib.add(OWNER, body)).id;
  }
  library() {
    return this.lib.entries(OWNER);
  }
  book(id: string, poll = false): Promise<LibraryEntry | null> {
    return poll ? this.lib.peek(OWNER, id) : this.lib.open(OWNER, id);
  }
  async transcript(id: string, chapter: number) {
    return toTranscript(await this.store.chapterLines(id, chapter));
  }
  async segmentUrl(id: string, _chapter: number, seq: number) {
    // A line corrected by the model has new audio under the same number.
    const key = `${id}/${seq}/${(await this.store.getBook(id))?.analyzer}`;
    const known = this.urls.get(key);
    if (known) {
      // Moves it to the end, so the line now playing is never the one revoked below.
      this.urls.delete(key);
      this.urls.set(key, known);
      return known;
    }
    const bytes = await this.store.segment(id, seq);
    if (!bytes) throw new ApiError("That line has not been generated yet.");
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "audio/mpeg" }));
    this.urls.set(key, url);
    if (this.urls.size > 200) {
      const [oldest, oldUrl] = this.urls.entries().next().value as [string, string];
      URL.revokeObjectURL(oldUrl);
      this.urls.delete(oldest);
    }
    return url;
  }
  async heartbeat(beat: Heartbeat) {
    await this.lib.heartbeat(OWNER, beat.bookId, beat.chapter, beat.positionMs, beat.lastVoice, beat.seq);
  }
  async remove(id: string) {
    await this.lib.remove(OWNER, id);
  }
  async downloadChapter(id: string, chapter: number) {
    const lines = await this.store.chapterLines(id, chapter);
    if (lines.some((l) => !l.ready)) return null;
    const parts = await Promise.all(lines.map((l) => this.store.segment(id, l.seq)));
    const blob = new Blob([joinSegments(parts.filter((p): p is Uint8Array => Boolean(p))) as BlobPart], { type: "audio/mpeg" });
    const book = await this.store.getBook(id);
    return { url: URL.createObjectURL(blob), filename: `${book?.title ?? "chapter"} ${chapter}.mp3` };
  }
  async signIn() {
    throw new ApiError("Accounts need the self-hosted server. Here, your library stays in this browser.");
  }
  async signOut() {}
  engineStatus() {
    return this.renderer.status;
  }
  onEngineStatus(listener: () => void) {
    const off = this.renderer.onChange(listener);
    return () => {
      off();
    };
  }
}
