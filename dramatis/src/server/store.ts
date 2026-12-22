// SQLite storage for the Node server. Audio stays in the database so one file is the whole library.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Progress, RenderedLine } from "../core/types.ts";
import type { Store, StoredBook, StoredLine } from "../core/library.ts";

interface LineRow {
  book: string;
  seq: number;
  chapter: number;
  line: number;
  text: string;
  character: string;
  is_spoken: number;
  role: "story" | "heading";
  confidence: number;
  duration_ms: number;
  ready: number;
  words: string | null;
}

const toLine = (r: LineRow): StoredLine => ({
  seq: r.seq,
  chapter: r.chapter,
  line: r.line,
  text: r.text,
  character: r.character,
  isSpoken: Boolean(r.is_spoken),
  role: r.role,
  confidence: r.confidence,
  durationMs: r.duration_ms,
  ready: Boolean(r.ready),
  words: r.words ? JSON.parse(r.words) : undefined,
});

export class SqliteStore implements Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS books (id TEXT PRIMARY KEY, owner TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS books_owner ON books(owner);
      CREATE TABLE IF NOT EXISTS lines (
        book TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, chapter INTEGER NOT NULL, line INTEGER NOT NULL, text TEXT NOT NULL,
        character TEXT NOT NULL, is_spoken INTEGER NOT NULL, role TEXT NOT NULL, confidence REAL NOT NULL,
        duration_ms INTEGER NOT NULL, ready INTEGER NOT NULL DEFAULT 0, words TEXT,
        PRIMARY KEY (book, seq)
      );
      CREATE INDEX IF NOT EXISTS lines_chapter ON lines(book, chapter, seq);
      CREATE TABLE IF NOT EXISTS segments (book TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, seq INTEGER NOT NULL, mp3 BLOB NOT NULL, PRIMARY KEY (book, seq));
      CREATE TABLE IF NOT EXISTS progress (owner TEXT NOT NULL, book TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, data TEXT NOT NULL, PRIMARY KEY (owner, book));
      CREATE TABLE IF NOT EXISTS shared (owner TEXT NOT NULL, book TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, PRIMARY KEY (owner, book));
      CREATE TABLE IF NOT EXISTS sessions (sid_hash TEXT PRIMARY KEY, owner TEXT NOT NULL, email TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS login_tokens (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, sid_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
    `);
  }

  private tx(fn: () => void): void {
    this.db.exec("BEGIN");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async putBook(book: StoredBook, lines: StoredLine[]): Promise<void> {
    const insertBook = this.db.prepare("INSERT INTO books (id, owner, status, data) VALUES (?, ?, ?, ?)");
    const insertLine = this.db.prepare("INSERT INTO lines (book, seq, chapter, line, text, character, is_spoken, role, confidence, duration_ms, ready, words) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    this.tx(() => {
      insertBook.run(book.id, book.owner, book.status, JSON.stringify(book));
      for (const l of lines) insertLine.run(book.id, l.seq, l.chapter, l.line, l.text, l.character, l.isSpoken ? 1 : 0, l.role, l.confidence, l.durationMs, l.ready ? 1 : 0, l.words ? JSON.stringify(l.words) : null);
    });
  }

  async saveBook(book: StoredBook): Promise<void> {
    this.db.prepare("UPDATE books SET owner = ?, status = ?, data = ? WHERE id = ?").run(book.owner, book.status, JSON.stringify(book), book.id);
  }

  private readBook(row: unknown): StoredBook | null {
    if (!row) return null;
    const { data, owner, status } = row as { data: string; owner: string; status: StoredBook["status"] };
    return { ...(JSON.parse(data) as StoredBook), owner, status };
  }

  async getBook(id: string): Promise<StoredBook | null> {
    return this.readBook(this.db.prepare("SELECT owner, status, data FROM books WHERE id = ?").get(id));
  }

  async deleteBook(id: string): Promise<void> {
    this.db.prepare("DELETE FROM books WHERE id = ?").run(id);
  }

  async ownedBooks(owner: string): Promise<StoredBook[]> {
    return this.db.prepare("SELECT owner, status, data FROM books WHERE owner = ?").all(owner).flatMap((r) => this.readBook(r) ?? []);
  }

  async unfinishedBooks(): Promise<StoredBook[]> {
    return this.db.prepare("SELECT owner, status, data FROM books WHERE status = 'generating'").all().flatMap((r) => this.readBook(r) ?? []);
  }

  async chapterLines(id: string, chapter: number): Promise<StoredLine[]> {
    return (this.db.prepare("SELECT * FROM lines WHERE book = ? AND chapter = ? ORDER BY seq").all(id, chapter) as unknown as LineRow[]).map(toLine);
  }

  async allLines(id: string): Promise<StoredLine[]> {
    return (this.db.prepare("SELECT * FROM lines WHERE book = ? ORDER BY seq").all(id) as unknown as LineRow[]).map(toLine);
  }

  async reassign(id: string, changes: { seq: number; character: string; confidence: number; clearAudio: boolean }[]): Promise<void> {
    const update = this.db.prepare("UPDATE lines SET character = ?, confidence = ? WHERE book = ? AND seq = ?");
    const clear = this.db.prepare("UPDATE lines SET ready = 0, words = NULL WHERE book = ? AND seq = ?");
    const removeAudio = this.db.prepare("DELETE FROM segments WHERE book = ? AND seq = ?");
    this.tx(() => {
      for (const c of changes) {
        update.run(c.character, c.confidence, id, c.seq);
        if (c.clearAudio) {
          clear.run(id, c.seq);
          removeAudio.run(id, c.seq);
        }
      }
    });
  }

  async saveRender(id: string, seq: number, render: RenderedLine): Promise<void> {
    this.tx(() => {
      const was = this.db.prepare("SELECT ready FROM lines WHERE book = ? AND seq = ?").get(id, seq) as { ready: number } | undefined;
      if (!was) return;
      this.db.prepare("INSERT OR REPLACE INTO segments (book, seq, mp3) VALUES (?, ?, ?)").run(id, seq, render.mp3);
      this.db.prepare("UPDATE lines SET ready = 1, duration_ms = ?, words = ? WHERE book = ? AND seq = ?").run(render.durationMs, JSON.stringify(render.words), id, seq);
      if (!was.ready) this.db.prepare("UPDATE books SET data = json_set(data, '$.readyLines', json_extract(data, '$.readyLines') + 1) WHERE id = ?").run(id);
    });
  }

  async segment(id: string, seq: number): Promise<Uint8Array | null> {
    const row = this.db.prepare("SELECT mp3 FROM segments WHERE book = ? AND seq = ?").get(id, seq) as { mp3: Uint8Array } | undefined;
    return row?.mp3 ?? null;
  }

  async getProgress(owner: string, id: string): Promise<Progress | null> {
    const row = this.db.prepare("SELECT data FROM progress WHERE owner = ? AND book = ?").get(owner, id) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as Progress) : null;
  }

  async setProgress(owner: string, id: string, progress: Progress): Promise<void> {
    this.db.prepare("INSERT OR REPLACE INTO progress (owner, book, data) VALUES (?, ?, ?)").run(owner, id, JSON.stringify(progress));
  }

  async addShared(owner: string, id: string): Promise<void> {
    this.db.prepare("INSERT OR IGNORE INTO shared (owner, book) VALUES (?, ?)").run(owner, id);
  }

  async removeShared(owner: string, id: string): Promise<void> {
    this.db.prepare("DELETE FROM shared WHERE owner = ? AND book = ?").run(owner, id);
  }

  async sharedBooks(owner: string): Promise<StoredBook[]> {
    return this.db.prepare("SELECT b.owner, b.status, b.data FROM books b JOIN shared s ON s.book = b.id WHERE s.owner = ?").all(owner).flatMap((r) => this.readBook(r) ?? []);
  }

  /** Signing in keeps what you made before signing in. */
  async transferOwner(from: string, to: string): Promise<void> {
    this.tx(() => {
      for (const b of this.db.prepare("SELECT id, data FROM books WHERE owner = ?").all(from) as { id: string; data: string }[]) {
        this.db.prepare("UPDATE books SET owner = ?, data = ? WHERE id = ?").run(to, JSON.stringify({ ...JSON.parse(b.data), owner: to }), b.id);
      }
      this.db.prepare("INSERT OR REPLACE INTO progress (owner, book, data) SELECT ?, book, data FROM progress WHERE owner = ?").run(to, from);
      this.db.prepare("DELETE FROM progress WHERE owner = ?").run(from);
      this.db.prepare("INSERT OR IGNORE INTO shared (owner, book) SELECT ?, book FROM shared WHERE owner = ?").run(to, from);
      this.db.prepare("DELETE FROM shared WHERE owner = ?").run(from);
      this.db.prepare("DELETE FROM shared WHERE owner = ? AND book IN (SELECT id FROM books WHERE owner = ?)").run(to, to);
    });
  }
}
