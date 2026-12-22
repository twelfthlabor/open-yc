// The three stores must behave the same, since the same library and generator run on each of them.
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { analyze, MemoryStore, type Store } from "../src/core/library.ts";
import { parsePlainText } from "../src/core/ingest/text.ts";
import { SqliteStore } from "../src/server/store.ts";
import { IdbStore } from "../web/src/backend/idb.ts";

const text = `"Who goes there, in the dark of the night, with no lantern and no name?" said Anna.\n\n"Only me, and I have come a very long way to see you, through the rain and over the hills."\n\n"Then show yourself right now, before I call for the guards," said Anna.`;
const audio = { mp3: new Uint8Array([1, 2]), durationMs: 700, words: [] };
let n = 0;

const stores: [string, () => Store][] = [
  ["memory", () => new MemoryStore()],
  ["sqlite", () => new SqliteStore(":memory:")],
  ["indexeddb", () => new IdbStore(`test-${n++}`)],
];

describe.each(stores)("the %s store", (_name, make) => {
  async function withBook() {
    const store = make();
    const { book, lines } = analyze(parsePlainText(text, "paste"), "me");
    await store.putBook(book, lines);
    return { store, book, lines };
  }

  it("counts finished lines and marks the book ready with the last one", async () => {
    const { store, book, lines } = await withBook();
    for (const l of lines) {
      expect((await store.getBook(book.id))!.status).toBe("generating");
      expect(await store.saveRender(book.id, l.seq, audio, "rules")).toBe(true);
      await store.saveRender(book.id, l.seq, audio, "rules");
    }
    expect(await store.getBook(book.id)).toMatchObject({ status: "ready", readyLines: lines.length });
    expect(await store.durationMs(book.id)).toBe(700 * lines.length);
  });

  it("recasts in one step and refuses audio made for the old cast", async () => {
    const { store, book, lines } = await withBook();
    for (const l of lines) await store.saveRender(book.id, l.seq, audio, "rules");
    await store.recast(book.id, book.cast, [{ seq: 2, character: "Peter", confidence: 0.9, clearAudio: true }, { seq: 0, character: "Anna", confidence: 0.9, clearAudio: false }]);
    expect(await store.getBook(book.id)).toMatchObject({ status: "generating", analyzer: "llm", readyLines: lines.length - 1 });
    expect(await store.segment(book.id, 2)).toBeNull();
    expect(await store.segment(book.id, 0)).not.toBeNull();
    expect(await store.saveRender(book.id, 2, audio, "rules")).toBe(false);
    expect((await store.allLines(book.id))[2]).toMatchObject({ character: "Peter", ready: false });
    expect(await store.saveRender(book.id, 2, audio, "llm")).toBe(true);
    expect((await store.getBook(book.id))!.status).toBe("ready");
  });

  it("changes a book's status without touching the rest, and never brings back a deleted book", async () => {
    const { store, book } = await withBook();
    await store.saveRender(book.id, 0, audio, "rules");
    await store.setStatus(book.id, "failed", "broken");
    expect(await store.getBook(book.id)).toMatchObject({ status: "failed", error: "broken", readyLines: 1 });
    await store.setStatus(book.id, "generating");
    expect((await store.getBook(book.id))!.error).toBeUndefined();
    await store.deleteBook(book.id);
    await store.setStatus(book.id, "ready");
    await store.recast(book.id, book.cast, [{ seq: 0, character: "Peter", confidence: 1, clearAudio: true }]);
    expect(await store.saveRender(book.id, 0, audio, "rules")).toBe(false);
    expect(await store.getBook(book.id)).toBeNull();
    expect(await store.segment(book.id, 0)).toBeNull();
  });
});
