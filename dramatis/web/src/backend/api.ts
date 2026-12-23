// What the web app needs from a backend. There are two: the Node server, and the hosted build that
// runs the same pipeline inside the browser.
import type { LibraryEntry, Transcript } from "../../../src/core/types.ts";

export interface Heartbeat {
  bookId: string;
  chapter: number;
  positionMs: number;
  lastVoice: string;
  seq: number;
}

export type EngineStatus = { state: "idle" } | { state: "loading"; percent: number; megabytes: number } | { state: "ready"; device: string } | { state: "failed"; message: string };

export interface Backend {
  readonly mode: "server" | "hosted";
  me(): Promise<{ email: string | null }>;
  addText(text: string): Promise<string>;
  addFile(file: File): Promise<string>;
  addLink(url: string): Promise<string>;
  library(): Promise<LibraryEntry[]>;
  /** Opening a book retries a failed one and shelves a shared one. Polling only reads it. */
  book(id: string, poll?: boolean): Promise<LibraryEntry | null>;
  transcript(id: string, chapter: number): Promise<Transcript>;
  segmentUrl(id: string, chapter: number, seq: number): Promise<string>;
  heartbeat(beat: Heartbeat): Promise<void>;
  remove(id: string): Promise<void>;
  /** A link to one finished chapter as a single file. */
  downloadChapter(id: string, chapter: number): Promise<{ url: string; filename: string } | null>;
  signIn(email: string): Promise<void>;
  signOut(): Promise<void>;
  engineStatus(): EngineStatus;
  onEngineStatus(listener: () => void): () => void;
}

export class ApiError extends Error {}

/** One shared object: React compares this by identity to decide whether to re-render. */
const SERVER_READY: EngineStatus = { state: "ready", device: "server" };

async function readError(res: Response): Promise<never> {
  let message = `The server returned an error (${res.status}).`;
  try {
    message = ((await res.json()) as { error?: string }).error ?? message;
  } catch {
    /* Keep the status message. */
  }
  throw new ApiError(message);
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) await readError(res);
  return (await res.json()) as T;
}

export class ServerBackend implements Backend {
  readonly mode = "server" as const;

  me() {
    return fetch("/api/me").then((r) => json<{ email: string | null }>(r));
  }
  private post(body: unknown) {
    return fetch("/api/books", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => json<{ id: string }>(r)).then((r) => r.id);
  }
  addText(text: string) {
    return this.post({ text });
  }
  addLink(url: string) {
    return this.post({ url });
  }
  addFile(file: File) {
    const form = new FormData();
    form.set("file", file);
    return fetch("/api/books", { method: "POST", body: form }).then((r) => json<{ id: string }>(r)).then((r) => r.id);
  }
  library() {
    return fetch("/api/books").then((r) => json<{ books: LibraryEntry[] }>(r)).then((r) => r.books);
  }
  async book(id: string, poll = false) {
    const res = await fetch(`/api/books/${encodeURIComponent(id)}${poll ? "?poll=1" : ""}`);
    return res.status === 404 ? null : json<LibraryEntry>(res);
  }
  transcript(id: string, chapter: number) {
    return fetch(`/api/listen/${id}/transcript.json?chapter=${chapter}`).then((r) => json<Transcript>(r));
  }
  async segmentUrl(id: string, chapter: number, seq: number) {
    return `/api/listen/${id}/seg/${String(chapter).padStart(4, "0")}/${String(seq).padStart(5, "0")}.mp3`;
  }
  async heartbeat(beat: Heartbeat) {
    await fetch("/api/playback/heartbeat", { method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify(beat) });
  }
  async remove(id: string) {
    await json(await fetch(`/api/books/${id}`, { method: "DELETE" }));
  }
  async downloadChapter(id: string, chapter: number) {
    return { url: `/api/listen/${id}/chapter/${chapter}/download.mp3`, filename: "" };
  }
  async signIn(email: string) {
    await json(await fetch("/api/auth/email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) }));
  }
  async signOut() {
    await fetch("/api/auth/logout", { method: "POST" });
  }
  engineStatus(): EngineStatus {
    return SERVER_READY;
  }
  onEngineStatus() {
    return () => {};
  }
}

export interface SampleIndexEntry {
  id: string;
  title: string;
  author: string;
  cast: string[];
  durationMs: number;
}

/** Stories rendered ahead of time, so anyone can listen right away with nothing to download. */
export async function sampleIndex(): Promise<SampleIndexEntry[]> {
  const res = await fetch("/samples/index.json");
  if (!res.ok) return [];
  return ((await res.json()) as { samples: SampleIndexEntry[] }).samples;
}

export const isSample = (id: string) => id.startsWith("sample-");

export const samples = {
  async book(id: string): Promise<LibraryEntry | null> {
    const res = await fetch(`/samples/${id}/book.json`);
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("json")) return null;
    return (await res.json()) as LibraryEntry;
  },
  async transcript(id: string): Promise<Transcript> {
    return (await fetch(`/samples/${id}/transcript.json`)).json();
  },
  segmentUrl(id: string, seq: number): string {
    return `/samples/${id}/${String(seq).padStart(5, "0")}.mp3`;
  },
};
