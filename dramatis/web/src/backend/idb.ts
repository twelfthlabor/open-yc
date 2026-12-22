// IndexedDB storage for the hosted build. A visitor's library and audio stay in their browser.
import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { BookStatus, Progress, RenderedLine } from "../../../src/core/types.ts";
import type { CastedMember } from "../../../src/core/cast/voices.ts";
import { recastBook, type Recast, type Store, type StoredBook, type StoredLine } from "../../../src/core/library.ts";

interface Schema extends DBSchema {
  books: { key: string; value: StoredBook };
  lines: { key: [string, number]; value: StoredLine & { book: string }; indexes: { chapter: [string, number] } };
  segments: { key: [string, number]; value: { book: string; seq: number; mp3: Uint8Array } };
  progress: { key: string; value: Progress & { book: string } };
}

export class IdbStore implements Store {
  private db: Promise<IDBPDatabase<Schema>>;

  constructor(name = "dramatis") {
    this.db = openDB<Schema>(name, 1, {
      upgrade(db) {
        db.createObjectStore("books", { keyPath: "id" });
        const lines = db.createObjectStore("lines", { keyPath: ["book", "seq"] });
        lines.createIndex("chapter", ["book", "chapter"]);
        db.createObjectStore("segments", { keyPath: ["book", "seq"] });
        db.createObjectStore("progress", { keyPath: "book" });
      },
    });
  }

  async putBook(book: StoredBook, lines: StoredLine[]): Promise<void> {
    const db = await this.db;
    const tx = db.transaction(["books", "lines"], "readwrite");
    void tx.objectStore("books").put(book);
    for (const l of lines) void tx.objectStore("lines").put({ ...l, book: book.id });
    await tx.done;
  }
  async setStatus(id: string, status: BookStatus, error?: string): Promise<void> {
    const tx = (await this.db).transaction("books", "readwrite");
    const book = await tx.store.get(id);
    if (book) void tx.store.put({ ...book, status, error });
    await tx.done;
  }
  async getBook(id: string): Promise<StoredBook | null> {
    return (await (await this.db).get("books", id)) ?? null;
  }
  async deleteBook(id: string): Promise<void> {
    const db = await this.db;
    const tx = db.transaction(["books", "lines", "segments", "progress"], "readwrite");
    void tx.objectStore("books").delete(id);
    const range = IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
    void tx.objectStore("lines").delete(range);
    void tx.objectStore("segments").delete(range);
    void tx.objectStore("progress").delete(id);
    await tx.done;
  }
  async ownedBooks(): Promise<StoredBook[]> {
    return (await this.db).getAll("books");
  }
  async unfinishedBooks(): Promise<StoredBook[]> {
    return (await (await this.db).getAll("books")).filter((b) => b.status === "generating");
  }
  private strip({ book: _book, ...line }: StoredLine & { book: string }): StoredLine {
    return line;
  }
  async chapterLines(id: string, chapter: number): Promise<StoredLine[]> {
    const rows = await (await this.db).getAllFromIndex("lines", "chapter", [id, chapter]);
    return rows.sort((a, b) => a.seq - b.seq).map(this.strip);
  }
  async allLines(id: string): Promise<StoredLine[]> {
    const rows = await (await this.db).getAll("lines", IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
    return rows.map(this.strip);
  }
  async durationMs(id: string): Promise<number> {
    return (await this.allLines(id)).reduce((n, l) => n + l.durationMs, 0);
  }
  async recast(id: string, cast: CastedMember[], changes: Recast[]): Promise<void> {
    const db = await this.db;
    const tx = db.transaction(["books", "lines", "segments"], "readwrite");
    const lines = tx.objectStore("lines");
    for (const c of changes) {
      const line = await lines.get([id, c.seq]);
      if (!line) continue;
      line.character = c.character;
      line.confidence = c.confidence;
      if (c.clearAudio) {
        line.ready = false;
        line.words = undefined;
        void tx.objectStore("segments").delete([id, c.seq]);
      }
      void lines.put(line);
    }
    const book = await tx.objectStore("books").get(id);
    const rows = await lines.getAll(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
    if (book) void tx.objectStore("books").put(recastBook(book, cast, rows.filter((l) => l.ready).length));
    await tx.done;
  }
  async saveRender(id: string, seq: number, render: RenderedLine, analyzer: StoredBook["analyzer"]): Promise<boolean> {
    const db = await this.db;
    const tx = db.transaction(["books", "lines", "segments"], "readwrite");
    const line = await tx.objectStore("lines").get([id, seq]);
    const book = await tx.objectStore("books").get(id);
    if (!line || !book || book.analyzer !== analyzer) {
      tx.abort();
      await tx.done.catch(() => {});
      return false;
    }
    if (!line.ready) book.readyLines++;
    if (book.readyLines === book.totalLines) book.status = "ready";
    line.ready = true;
    line.durationMs = render.durationMs;
    line.words = render.words;
    void tx.objectStore("lines").put(line);
    void tx.objectStore("books").put(book);
    void tx.objectStore("segments").put({ book: id, seq, mp3: render.mp3 });
    await tx.done;
    return true;
  }
  async segment(id: string, seq: number): Promise<Uint8Array | null> {
    return (await (await this.db).get("segments", [id, seq]))?.mp3 ?? null;
  }
  async getProgress(_owner: string, id: string): Promise<Progress | null> {
    const row = await (await this.db).get("progress", id);
    if (!row) return null;
    const { book: _book, ...progress } = row;
    return progress;
  }
  async setProgress(_owner: string, id: string, progress: Progress): Promise<void> {
    await (await this.db).put("progress", { ...progress, book: id });
  }
  // One browser is one listener, so nothing is ever shared from another owner here.
  async addShared(): Promise<void> {}
  async removeShared(): Promise<void> {}
  async sharedBooks(): Promise<StoredBook[]> {
    return [];
  }
  async transferOwner(): Promise<void> {}
}
