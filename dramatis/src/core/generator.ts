// Turns lines into audio one at a time, starting wherever the listener is. A seek takes effect on the
// next line, so playback catches up to where someone jumped without waiting for the rest.
import type { Hooks, StoredBook, StoredLine, Store } from "./library.ts";
import type { LineRenderer } from "./render.ts";

interface Focus {
  chapter: number;
  seq: number;
}

const MAX_FAILURES_IN_A_ROW = 3;

export class Generator implements Hooks {
  private store: Store;
  private renderer: LineRenderer;
  private queue: string[] = [];
  private focusByBook = new Map<string, Focus>();
  private pending = new Map<string, Map<number, StoredLine>>();
  private failures = new Map<string, number>();
  private running: Promise<void> | null = null;
  /** Counts calls to forget, so lines read from the store before one are not used after it. */
  private forgets = 0;
  /** The book the listener touched most recently goes first. */
  private activeBook: string | null = null;
  onLine: ((bookId: string, seq: number) => void) | null = null;

  constructor(store: Store, renderer: LineRenderer) {
    this.store = store;
    this.renderer = renderer;
  }

  /** Picks up books left unfinished by a restart. */
  async resume(): Promise<void> {
    for (const book of await this.store.unfinishedBooks()) this.wake(book.id);
  }

  wake(bookId: string): void {
    if (!this.queue.includes(bookId)) this.queue.push(bookId);
    this.running ??= this.loop();
  }

  focus(bookId: string, chapter: number, seq: number): void {
    this.focusByBook.set(bookId, { chapter, seq });
    this.activeBook = bookId;
    this.wake(bookId);
  }

  forget(bookId: string): void {
    this.forgets++;
    this.pending.delete(bookId);
    this.failures.delete(bookId);
  }

  /** Resolves once there is nothing left to generate. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private async pendingFor(bookId: string): Promise<Map<number, StoredLine>> {
    let map = this.pending.get(bookId);
    if (!map) {
      const lines = await this.store.allLines(bookId);
      map = new Map(lines.filter((l) => !l.ready).map((l) => [l.seq, l]));
      this.pending.set(bookId, map);
    }
    return map;
  }

  private nextLine(map: Map<number, StoredLine>, focus: Focus | undefined): StoredLine | null {
    if (!map.size) return null;
    let best: StoredLine | null = null;
    for (const line of map.values()) {
      if (!focus) {
        if (!best || line.seq < best.seq) best = line;
        continue;
      }
      // From the listener forward first, then anything earlier they skipped past.
      const rank = (l: StoredLine) => (l.seq >= focus.seq ? l.seq - focus.seq : 1e9 + l.seq);
      if (!best || rank(line) < rank(best)) best = line;
    }
    return best;
  }

  private async loop(): Promise<void> {
    try {
      while (this.queue.length) {
        const bookId = this.activeBook && this.queue.includes(this.activeBook) ? this.activeBook : this.queue[0];
        const forgets = this.forgets;
        const book = await this.store.getBook(bookId);
        const map = await this.pendingFor(bookId);
        if (forgets !== this.forgets) {
          this.pending.delete(bookId);
          continue;
        }
        const line = this.nextLine(map, this.focusByBook.get(bookId));
        if (!book || book.status === "failed" || !line) {
          this.drop(bookId);
          continue;
        }
        await this.renderOne(book, line, map);
      }
    } catch (error) {
      // The store itself failed. The next wake tries again.
      console.error("audio generation stopped:", error);
      this.queue = [];
    } finally {
      // In the same step as the last queue check, so a wake can never fall in between.
      this.running = null;
    }
  }

  private drop(bookId: string): void {
    this.queue = this.queue.filter((b) => b !== bookId);
    if (this.activeBook === bookId) this.activeBook = null;
    this.pending.delete(bookId);
  }

  private async renderOne(book: StoredBook, line: StoredLine, map: Map<number, StoredLine>): Promise<void> {
    const member = book.cast.find((c) => c.name === line.character) ?? book.cast.find((c) => c.name === "Narrator");
    try {
      const render = await this.renderer.render(line.text, member?.voice ?? "af_heart", member?.speed ?? 1);
      // The book may have been deleted, or the line reassigned, while this was rendering.
      if (this.pending.get(book.id) !== map) return;
      if (!(await this.store.saveRender(book.id, line.seq, render, book.analyzer))) {
        this.pending.delete(book.id);
        return;
      }
      map.delete(line.seq);
      this.failures.delete(book.id);
      this.onLine?.(book.id, line.seq);
    } catch (error) {
      if (this.pending.get(book.id) !== map) return;
      const count = (this.failures.get(book.id) ?? 0) + 1;
      this.failures.set(book.id, count);
      console.error(`could not render line ${line.seq} of ${book.id}:`, error);
      if (count >= MAX_FAILURES_IN_A_ROW) {
        await this.store.setStatus(book.id, "failed", "The speech model failed on several lines in a row. Reload to try again.");
        this.drop(book.id);
      }
    }
  }
}
