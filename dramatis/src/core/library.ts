// Books, lines and listening progress, independent of where they are stored. The server backs this
// with SQLite and the hosted app with IndexedDB.
import type { Book, CastMember, ChapterInfo, Gender, LibraryEntry, Line, ParsedBook, Progress, RenderedLine, TimedWord, Transcript } from "./types.ts";
import { attribute, NARRATOR, type ScriptLine } from "./cast/attribute.ts";
import { castVoices, type CastedMember } from "./cast/voices.ts";
import { refineWithLlm, type Provider } from "./cast/llm.ts";
import { countWords, InputError, isChapterHeading, parsePlainText } from "./ingest/text.ts";
import { estimateDurationMs, estimateWords } from "./timing.ts";

export interface StoredLine {
  seq: number;
  chapter: number;
  line: number;
  text: string;
  character: string;
  isSpoken: boolean;
  role: "story" | "heading";
  confidence: number;
  durationMs: number;
  ready: boolean;
  words?: TimedWord[];
}

export interface StoredBook extends Book {
  cast: CastedMember[];
}

export interface Store {
  putBook(book: StoredBook, lines: StoredLine[]): Promise<void>;
  saveBook(book: StoredBook): Promise<void>;
  getBook(id: string): Promise<StoredBook | null>;
  deleteBook(id: string): Promise<void>;
  ownedBooks(owner: string): Promise<StoredBook[]>;
  /** Books that were still being generated, to resume after a restart. */
  unfinishedBooks(): Promise<StoredBook[]>;
  chapterLines(id: string, chapter: number): Promise<StoredLine[]>;
  allLines(id: string): Promise<StoredLine[]>;
  /** Replaces speakers and clears audio for the given lines. */
  reassign(id: string, changes: { seq: number; character: string; confidence: number; clearAudio: boolean }[]): Promise<void>;
  saveRender(id: string, seq: number, render: RenderedLine): Promise<void>;
  segment(id: string, seq: number): Promise<Uint8Array | null>;
  getProgress(owner: string, id: string): Promise<Progress | null>;
  setProgress(owner: string, id: string, progress: Progress): Promise<void>;
  addShared(owner: string, id: string): Promise<void>;
  removeShared(owner: string, id: string): Promise<void>;
  sharedBooks(owner: string): Promise<StoredBook[]>;
  transferOwner(from: string, to: string): Promise<void>;
}

export function newId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

export interface Analysis {
  book: StoredBook;
  lines: StoredLine[];
  script: ScriptLine[];
}

/** Finds the cast and writes the script. Takes milliseconds, so a book can start playing right away. */
export function analyze(parsed: ParsedBook, owner: string): Analysis {
  if (!parsed.chapters.length) throw new InputError("No story text was found.");
  const paragraphs: string[] = [];
  const chapterOf: number[] = [];
  const headings = new Set<number>();
  parsed.chapters.forEach((ch, c) => {
    ch.paragraphs.forEach((p, k) => {
      if (k === 0 && (p === ch.title || isChapterHeading(p))) headings.add(paragraphs.length);
      if (c === 0 && k === 0 && p === parsed.title) headings.add(paragraphs.length);
      paragraphs.push(p);
      chapterOf.push(c + 1);
    });
  });
  const { lines: script, characters } = attribute(paragraphs, {
    isHeading: (p) => isChapterHeading(p) || p === parsed.title || parsed.chapters.some((ch) => ch.title === p),
  });
  const cast = castVoices(characters);
  const lines: StoredLine[] = [];
  const counters = new Map<number, number>();
  const words = new Map<number, number>();
  script.forEach((l, seq) => {
    const chapter = chapterOf[l.paragraph] ?? 1;
    const line = counters.get(chapter) ?? 0;
    counters.set(chapter, line + 1);
    words.set(chapter, (words.get(chapter) ?? 0) + countWords(l.text));
    lines.push({ seq, chapter, line, text: l.text, character: l.speaker, isSpoken: l.isSpoken, role: l.role, confidence: l.confidence, durationMs: estimateDurationMs(l.text), ready: false });
  });
  const chapters: ChapterInfo[] = parsed.chapters.map((ch, i) => ({ number: i + 1, title: ch.title, words: words.get(i + 1) ?? 0 }));
  const book: StoredBook = {
    id: newId(),
    owner,
    title: parsed.title,
    author: parsed.author,
    source: parsed.source,
    createdAt: Date.now(),
    status: "generating",
    analyzer: "rules",
    words: chapters.reduce((n, c) => n + c.words, 0),
    chapters,
    cast,
    totalLines: lines.length,
    readyLines: 0,
  };
  return { book, lines, script };
}

export function toTranscript(lines: StoredLine[]): Transcript {
  let at = 0;
  const out: Line[] = lines.map((l) => {
    const startMs = at;
    at += l.durationMs;
    return {
      seq: l.seq,
      chapter: l.chapter,
      line: l.line,
      text: l.text,
      character: l.character,
      isSpoken: l.isSpoken,
      voiced: true,
      role: l.role,
      startMs,
      durationMs: l.durationMs,
      ready: l.ready,
      estimatedWords: estimateWords(l.text, startMs, l.durationMs),
      words: l.words,
    };
  });
  return { lines: out, timingVersion: "pause-1" };
}

/** An HLS playlist of the finished lines, in order. It grows until the chapter is done, then closes. */
export function chapterPlaylist(lines: StoredLine[], segmentUrl: (l: StoredLine) => string): string {
  const out = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-PLAYLIST-TYPE:EVENT"];
  const ready: StoredLine[] = [];
  for (const l of lines) {
    if (!l.ready) break;
    ready.push(l);
  }
  const longest = ready.reduce((m, l) => Math.max(m, l.durationMs), 1000);
  out.push(`#EXT-X-TARGETDURATION:${Math.ceil(longest / 1000)}`, "#EXT-X-MEDIA-SEQUENCE:0");
  for (const l of ready) out.push(`#EXTINF:${(l.durationMs / 1000).toFixed(6)},`, segmentUrl(l));
  if (ready.length === lines.length) out.push("#EXT-X-ENDLIST");
  return `${out.join("\n")}\n`;
}

export function publicCast(cast: CastedMember[]): CastMember[] {
  return cast.map(({ speed: _speed, ...rest }) => rest);
}

export interface Hooks {
  /** A book exists or changed, so the generator should look for work. */
  wake(bookId: string): void;
  /** Where the listener is, so audio is generated from there first. */
  focus(bookId: string, chapter: number, seq: number): void;
  /** Lines are gone or replaced, so anything cached about the book is stale. */
  forget(bookId: string): void;
}

export class Library {
  readonly store: Store;
  private hooks: Hooks;
  private provider: Provider | null;

  constructor(store: Store, hooks: Hooks, provider: Provider | null = null) {
    this.store = store;
    this.hooks = hooks;
    this.provider = provider;
  }

  setProvider(provider: Provider | null): void {
    this.provider = provider;
  }

  async addText(owner: string, text: string, title?: string): Promise<StoredBook> {
    const parsed = parsePlainText(text, "paste");
    return this.add(owner, title?.trim() ? { ...parsed, title: title.trim() } : parsed);
  }

  async add(owner: string, parsed: ParsedBook): Promise<StoredBook> {
    const { book, lines, script } = analyze(parsed, owner);
    await this.store.putBook(book, lines);
    this.hooks.wake(book.id);
    if (this.provider) void this.refine(book.id, script, this.provider);
    return book;
  }

  /** The first audio plays from the rules. Lines the model corrects are rendered again. */
  private async refine(id: string, script: ScriptLine[], provider: Provider): Promise<void> {
    const result = await refineWithLlm(script, provider);
    if (!result.applied) return;
    const book = await this.store.getBook(id);
    if (!book) return;
    const existing = await this.store.allLines(id);
    const counts = new Map<string, number>();
    result.lines.forEach((l) => counts.set(l.speaker, (counts.get(l.speaker) ?? 0) + 1));
    const genderOf = (name: string): Gender => result.genders.get(name) ?? book.cast.find((c) => c.name === name)?.gender ?? "unknown";
    const cast = castVoices([...counts].map(([name, n]) => ({ name, gender: genderOf(name), lines: n })));
    const voiceOf = (list: CastedMember[], name: string) => {
      const m = list.find((c) => c.name === name);
      return m ? `${m.voice}/${m.speed}` : "";
    };
    const changes = existing.flatMap((l) => {
      const next = result.lines[l.seq];
      if (!next) return [];
      const clearAudio = l.ready && voiceOf(book.cast, l.character) !== voiceOf(cast, next.speaker);
      return next.speaker === l.character && !clearAudio ? [] : [{ seq: l.seq, character: next.speaker, confidence: next.confidence, clearAudio }];
    });
    await this.store.reassign(id, changes);
    const fresh = await this.store.getBook(id);
    if (!fresh) return;
    const remaining = (await this.store.allLines(id)).filter((l) => l.ready).length;
    await this.store.saveBook({ ...fresh, cast, analyzer: "llm", readyLines: remaining, status: remaining === fresh.totalLines ? "ready" : "generating" });
    this.hooks.forget(id);
    this.hooks.wake(id);
  }

  async entries(owner: string): Promise<LibraryEntry[]> {
    const [owned, shared] = await Promise.all([this.store.ownedBooks(owner), this.store.sharedBooks(owner)]);
    const list: LibraryEntry[] = [];
    for (const [books, relation] of [[owned, "yours"], [shared, "shared"]] as const) {
      for (const b of books) {
        const progress = await this.store.getProgress(owner, b.id);
        const lines = await this.store.allLines(b.id);
        list.push({ ...b, cast: publicCast(b.cast), relation, progress, durationMs: lines.reduce((n, l) => n + l.durationMs, 0) });
      }
    }
    return list.sort((a, b) => (b.progress?.updatedAt ?? b.createdAt) - (a.progress?.updatedAt ?? a.createdAt));
  }

  /** Reads a book. Opening someone else's link puts it on your shelf as shared. */
  async open(owner: string, id: string): Promise<LibraryEntry | null> {
    let book = await this.store.getBook(id);
    if (!book) return null;
    if (book.owner !== owner) await this.store.addShared(owner, id);
    // A failed book gets another try each time someone opens it.
    if (book.status === "failed") {
      book = { ...book, status: "generating", error: undefined };
      await this.store.saveBook(book);
      this.hooks.forget(id);
      this.hooks.wake(id);
    }
    const lines = await this.store.allLines(id);
    const progress = await this.store.getProgress(owner, id);
    return { ...book, cast: publicCast(book.cast), relation: book.owner === owner ? "yours" : "shared", progress, durationMs: lines.reduce((n, l) => n + l.durationMs, 0) };
  }

  async heartbeat(owner: string, id: string, chapter: number, positionMs: number, lastVoice: string, seq: number): Promise<void> {
    const book = await this.store.getBook(id);
    if (!book) return;
    await this.store.setProgress(owner, id, { chapter, positionMs: Math.max(0, positionMs), lastVoice: lastVoice === NARRATOR ? NARRATOR : lastVoice.slice(0, 80), updatedAt: Date.now() });
    this.hooks.focus(id, chapter, seq);
  }

  async remove(owner: string, id: string): Promise<boolean> {
    const book = await this.store.getBook(id);
    if (!book) return false;
    if (book.owner === owner) {
      await this.store.deleteBook(id);
      this.hooks.forget(id);
      return true;
    }
    await this.store.removeShared(owner, id);
    return true;
  }
}

// ---- In-memory store, for tests ----

export class MemoryStore implements Store {
  books = new Map<string, StoredBook>();
  lines = new Map<string, StoredLine[]>();
  segments = new Map<string, Uint8Array>();
  progress = new Map<string, Progress>();
  shared = new Set<string>();

  async putBook(book: StoredBook, lines: StoredLine[]): Promise<void> {
    this.books.set(book.id, structuredClone(book));
    this.lines.set(book.id, structuredClone(lines));
  }
  async saveBook(book: StoredBook): Promise<void> {
    this.books.set(book.id, structuredClone(book));
  }
  async getBook(id: string): Promise<StoredBook | null> {
    return structuredClone(this.books.get(id) ?? null);
  }
  async deleteBook(id: string): Promise<void> {
    this.books.delete(id);
    this.lines.delete(id);
  }
  async ownedBooks(owner: string): Promise<StoredBook[]> {
    return [...this.books.values()].filter((b) => b.owner === owner).map((b) => structuredClone(b));
  }
  async unfinishedBooks(): Promise<StoredBook[]> {
    return [...this.books.values()].filter((b) => b.status === "generating").map((b) => structuredClone(b));
  }
  async chapterLines(id: string, chapter: number): Promise<StoredLine[]> {
    return structuredClone((this.lines.get(id) ?? []).filter((l) => l.chapter === chapter));
  }
  async allLines(id: string): Promise<StoredLine[]> {
    return structuredClone(this.lines.get(id) ?? []);
  }
  async reassign(id: string, changes: { seq: number; character: string; confidence: number; clearAudio: boolean }[]): Promise<void> {
    const lines = this.lines.get(id) ?? [];
    for (const c of changes) {
      const l = lines[c.seq];
      l.character = c.character;
      l.confidence = c.confidence;
      if (c.clearAudio) {
        l.ready = false;
        l.words = undefined;
        this.segments.delete(`${id}/${c.seq}`);
      }
    }
  }
  async saveRender(id: string, seq: number, render: RenderedLine): Promise<void> {
    const line = this.lines.get(id)?.[seq];
    const book = this.books.get(id);
    if (!line || !book) return;
    if (!line.ready) book.readyLines++;
    line.ready = true;
    line.durationMs = render.durationMs;
    line.words = render.words;
    this.segments.set(`${id}/${seq}`, render.mp3);
  }
  async segment(id: string, seq: number): Promise<Uint8Array | null> {
    return this.segments.get(`${id}/${seq}`) ?? null;
  }
  async getProgress(owner: string, id: string): Promise<Progress | null> {
    return this.progress.get(`${owner}/${id}`) ?? null;
  }
  async setProgress(owner: string, id: string, progress: Progress): Promise<void> {
    this.progress.set(`${owner}/${id}`, progress);
  }
  async addShared(owner: string, id: string): Promise<void> {
    this.shared.add(`${owner}/${id}`);
  }
  async removeShared(owner: string, id: string): Promise<void> {
    this.shared.delete(`${owner}/${id}`);
  }
  async sharedBooks(owner: string): Promise<StoredBook[]> {
    return [...this.shared].filter((k) => k.startsWith(`${owner}/`)).flatMap((k) => {
      const book = this.books.get(k.split("/")[1]);
      return book ? [structuredClone(book)] : [];
    });
  }
  async transferOwner(from: string, to: string): Promise<void> {
    for (const b of this.books.values()) if (b.owner === from) b.owner = to;
  }
}
