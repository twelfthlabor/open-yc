import { useEffect, useMemo, useState } from "react";
import type { Backend } from "../backend/api.ts";
import type { LibraryEntry } from "../../../src/core/types.ts";
import { formatTime, navigate } from "../format.ts";
import { AddBook } from "./AddBook.tsx";

type Filter = "all" | "yours" | "shared" | "listening";

/** A generated poster: the title in wood type, and the cast billed underneath. */
function Cover({ book }: { book: LibraryEntry }) {
  const seed = [...book.id].reduce((n, c) => n + c.charCodeAt(0), 0);
  const names = book.cast.filter((c) => c.name !== "Narrator").slice(0, 3);
  const width = book.title.length > 24 ? 50 : book.title.length > 12 ? 70 : 110;
  return (
    <div className="cover" style={{ "--ink": `var(--c${(seed % 7) + 1})`, "--w": width } as React.CSSProperties} aria-hidden="true">
      <span className="cover-title">{book.title}</span>
      <span className="cover-cast">{names.map((n) => n.name).join("\n") || "A story"}</span>
    </div>
  );
}

function timeLeft(book: LibraryEntry): number {
  if (!book.progress) return book.durationMs;
  const before = book.chapters.filter((c) => c.number < book.progress!.chapter);
  const share = book.words ? before.reduce((n, c) => n + c.words, 0) / book.words : 0;
  return Math.max(0, book.durationMs - share * book.durationMs - book.progress.positionMs);
}

export function Library({ backend }: { backend: Backend }) {
  const [books, setBooks] = useState<LibraryEntry[] | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [confirming, setConfirming] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");

  const load = () => backend.library().then(setBooks).catch(() => setError("Your library could not be loaded. Reload the page to try again."));
  useEffect(() => {
    document.title = "Your library: dramatis";
    void load();
  }, []);

  const shown = useMemo(() => (books ?? []).filter((b) => filter === "all" || (filter === "listening" ? Boolean(b.progress) : b.relation === filter)), [books, filter]);
  const latest = useMemo(() => (books ?? []).find((b) => b.progress && timeLeft(b) > 1000), [books]);
  const empty = books !== null && books.length === 0;

  const remove = async (id: string) => {
    await backend.remove(id);
    setConfirming(null);
    await load();
  };

  return (
    <main className="page">
      <div className="page-head">
        <h1 className="display">Your library</h1>
        {!empty && <button type="button" onClick={() => setAdding(!adding)} aria-expanded={adding}>Add a book</button>}
      </div>
      {error && <p className="notice error" role="alert">{error}</p>}
      {(empty || adding) && <AddBook backend={backend} />}
      {empty && <p className="hint big">Nothing here yet. Add a story above and the cast gets to work.</p>}

      {latest && (
        <a className="continue" href={`/f/${latest.id}`} onClick={navigate(`/f/${latest.id}`)}>
          <span className="continue-label">Continue listening</span>
          <strong>{latest.title}</strong>
          <span>
            {latest.chapters.find((c) => c.number === latest.progress?.chapter)?.title}. {formatTime(timeLeft(latest))} left. Last voice: {latest.progress?.lastVoice}
          </span>
          <span className="meter"><span style={{ width: `${Math.min(100, 100 - (timeLeft(latest) / Math.max(1, latest.durationMs)) * 100)}%` }} /></span>
        </a>
      )}

      {!empty && books && (
        <>
          <div className="filters" role="group" aria-label="Filter books">
            {(["all", "yours", "shared", "listening"] as const).map((f) => (
              <button key={f} type="button" className="chip" aria-pressed={filter === f} onClick={() => setFilter(f)}>
                {f === "all" ? "All" : f === "yours" ? "Yours" : f === "shared" ? "Shared with you" : "In progress"}
              </button>
            ))}
          </div>
          {shown.length === 0 && <p className="hint">No books in this view.</p>}
          <ul className="shelf">
            {shown.map((b) => (
              <li key={b.id}>
                <a href={`/f/${b.id}`} onClick={navigate(`/f/${b.id}`)}>
                  <Cover book={b} />
                  <strong>{b.title}</strong>
                </a>
                <p className="hint">
                  {b.chapters.length === 1 ? "1 chapter" : `${b.chapters.length} chapters`}, {b.cast.length} voices
                  {b.status === "generating" ? `, ${b.totalLines ? Math.round((b.readyLines / b.totalLines) * 100) : 0}% generated` : ""}
                  {b.status === "failed" ? ", needs a retry" : ""}
                </p>
                {confirming === b.id ? (
                  <p className="confirm">
                    <button type="button" className="text-link danger" onClick={() => void remove(b.id)}>{b.relation === "yours" ? "Delete it and its audio" : "Remove from my shelf"}</button>{" "}
                    <button type="button" className="text-link" onClick={() => setConfirming(null)}>Keep it</button>
                  </p>
                ) : (
                  <button type="button" className="text-link quiet" aria-label={`Remove ${b.title}`} onClick={() => setConfirming(b.id)}>Remove</button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </main>
  );
}
