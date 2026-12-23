import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { LibraryEntry, Line } from "../../../src/core/types.ts";
import { isSample, samples, type Backend } from "../backend/api.ts";
import { Engine } from "../engine.ts";
import { formatTime, initials, navigate } from "../format.ts";
import { Score } from "./Score.tsx";

const POLL_MS = 2000;
const HEARTBEAT_MS = 10000;
const USER_SCROLL_PAUSE_MS = 6000;

function activeWord(line: Line, positionMs: number): number {
  const inLine = positionMs - line.startMs;
  if (line.words?.length) {
    let found = 0;
    for (let i = 0; i < line.words.length; i++) if (line.words[i].startMs <= inLine) found = i;
    return found;
  }
  let found = 0;
  for (let i = 0; i < line.estimatedWords.length; i++) if (line.estimatedWords[i].atMs <= positionMs) found = i;
  return found;
}

const ScriptLine = memo(function ScriptLine({ line, color, showCue, isCurrent, word, onTap }: { line: Line; color: number; showCue: boolean; isCurrent: boolean; word: number; onTap: (seq: number) => void }) {
  const className = `line ${line.isSpoken ? "spoken" : "narration"}${line.role === "heading" ? " heading" : ""}${isCurrent ? " current" : ""}${line.ready ? "" : " pending"}`;
  const words = line.text.split(/\s+/).filter(Boolean);
  return (
    <div className={className} data-seq={line.seq} style={{ "--ink": `var(--c${color})` } as React.CSSProperties}>
      <span className="cue">{showCue && line.isSpoken ? line.character : ""}</span>
      <button type="button" className="line-text" onClick={() => onTap(line.seq)} aria-label={`Play from: ${line.text.slice(0, 80)}`}>
        {isCurrent
          ? words.map((w, i) => (
              <span key={i} className={i === word ? "word on" : "word"}>
                {w}{" "}
              </span>
            ))
          : line.text}
      </button>
    </div>
  );
});

function useEngine(engine: Engine) {
  return useSyncExternalStore(
    useCallback((cb) => engine.subscribe(cb), [engine]),
    () => engine.state,
  );
}

export function Player({ backend, id }: { backend: Backend; id: string }) {
  const engine = useMemo(() => new Engine(), []);
  const state = useEngine(engine);
  const engineStatus = useSyncExternalStore(
    useCallback((cb) => backend.onEngineStatus(cb), [backend]),
    () => backend.engineStatus(),
  );
  const [book, setBook] = useState<LibraryEntry | null>(null);
  const [missing, setMissing] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);
  const [chapter, setChapter] = useState(0);
  const [panel, setPanel] = useState(false);
  const [copied, setCopied] = useState(false);
  const sample = isSample(id);
  const scriptEl = useRef<HTMLDivElement>(null);
  const lastScroll = useRef(0);
  const autoplay = useRef(true);
  const chapterRef = useRef(0);
  const opening = useRef(0);
  const resume = useRef<number | null>(null);

  const transcript = useCallback((n: number) => (sample ? samples.transcript(id) : backend.transcript(id, n)), [backend, id, sample]);
  const resolver = useCallback((line: Line) => (sample ? Promise.resolve(samples.segmentUrl(id, line.seq)) : backend.segmentUrl(id, line.chapter, line.seq)), [backend, id, sample]);
  const current = lines[state.index];

  const beat = useCallback(() => {
    if (sample) return;
    const line = engine.lines[engine.state.index];
    if (!line) return;
    void backend.heartbeat({ bookId: id, chapter: chapterRef.current, positionMs: Math.round(engine.state.positionMs), lastVoice: line.character, seq: line.seq }).catch(() => {});
  }, [backend, engine, id, sample]);

  const openChapter = useCallback(
    async (n: number, positionMs: number, play: boolean) => {
      const turn = ++opening.current;
      const t = await transcript(n);
      if (turn !== opening.current) return; // Another chapter was picked meanwhile.
      chapterRef.current = n;
      setChapter(n);
      setLines(t.lines);
      engine.load(t.lines, resolver, positionMs);
      if (play) engine.play();
      lastScroll.current = 0;
    },
    [engine, resolver, transcript],
  );

  // Open the book and resume from the saved place.
  useEffect(() => {
    let live = true;
    void (async () => {
      const entry = sample ? await samples.book(id) : await backend.book(id);
      if (!live) return;
      if (!entry) {
        setMissing(true);
        return;
      }
      setBook(entry);
      document.title = `${entry.title}: dramatis`;
      resume.current = entry.progress?.positionMs ?? 0;
      // Opening a book plays it, as long as the browser allows sound here.
      await openChapter(entry.progress?.chapter ?? 1, entry.progress?.positionMs ?? 0, autoplay.current);
    })();
    return () => {
      live = false;
    };
  }, [backend, id, sample, openChapter]);

  useEffect(() => () => engine.destroy(), [engine]);

  // While a book generates, the transcript and book grow.
  useEffect(() => {
    if (sample || !book || book.status !== "generating" || !chapter) return;
    const timer = setInterval(() => {
      void (async () => {
        // The book first: polling stops once it is ready, so the script read after it has every line.
        const n = chapterRef.current;
        const entry = await backend.book(id, true);
        const t = await backend.transcript(id, n);
        if (n === chapterRef.current) {
          setLines(t.lines);
          engine.refresh(t.lines);
        }
        if (entry) setBook(entry);
      })().catch(() => {});
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [backend, book, chapter, engine, id, sample]);

  useEffect(() => {
    if (sample) return;
    const timer = setInterval(() => {
      if (engine.state.playing) beat();
    }, HEARTBEAT_MS);
    const leave = () => beat();
    window.addEventListener("pagehide", leave);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pagehide", leave);
      beat();
    };
  }, [beat, engine, sample]);

  // When a line is not ready, tell the generator to start there.
  useEffect(() => {
    engine.onNeedLine = () => beat();
  }, [beat, engine]);

  useEffect(() => {
    engine.onChapterEnd = () => {
      const next = chapterRef.current + 1;
      if (book && next <= book.chapters.length) void openChapter(next, 0, true);
    };
  }, [book, engine, openChapter]);

  // Keep the current line in view unless the reader has scrolled away.
  useEffect(() => {
    if (!current || Date.now() - lastScroll.current < USER_SCROLL_PAUSE_MS) return;
    const el = scriptEl.current?.querySelector<HTMLElement>(`[data-seq="${current.seq}"]`);
    if (!el) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
  }, [current?.seq]);

  useEffect(() => {
    const onScroll = (e: Event) => {
      if (e.isTrusted && (e.type === "wheel" || e.type === "touchmove")) lastScroll.current = Date.now();
    };
    window.addEventListener("wheel", onScroll, { passive: true });
    window.addEventListener("touchmove", onScroll, { passive: true });
    return () => {
      window.removeEventListener("wheel", onScroll);
      window.removeEventListener("touchmove", onScroll);
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === " " && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        engine.toggle();
      } else if (e.key === "ArrowRight") engine.seekMs(engine.state.positionMs + 10000);
      else if (e.key === "ArrowLeft") engine.seekMs(engine.state.positionMs - 10000);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [engine]);

  // Lock-screen controls and title.
  useEffect(() => {
    if (!("mediaSession" in navigator) || !book) return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: book.title, artist: current?.character ?? book.author, album: book.chapters[chapter - 1]?.title ?? "" });
    navigator.mediaSession.setActionHandler("play", () => engine.play());
    navigator.mediaSession.setActionHandler("pause", () => engine.pause());
    navigator.mediaSession.setActionHandler("seekforward", () => engine.seekMs(engine.state.positionMs + 10000));
    navigator.mediaSession.setActionHandler("seekbackward", () => engine.seekMs(engine.state.positionMs - 10000));
  }, [book, chapter, current?.character, engine]);

  const colorOf = useMemo(() => new Map(book?.cast.map((c) => [c.name, c.color])), [book?.cast]);
  const word = current ? activeWord(current, state.positionMs) : 0;
  const tap = useCallback(
    (seq: number) => {
      lastScroll.current = 0;
      engine.seekLine(seq);
      engine.play();
      beat();
    },
    [beat, engine],
  );
  const seek = useCallback(
    (ms: number) => {
      lastScroll.current = 0;
      engine.seekMs(ms);
      beat();
    },
    [beat, engine],
  );

  if (missing) {
    return (
      <main className="page narrow">
        <h1 className="display small">That book is not here</h1>
        <p>Its link may be wrong, or it was removed. In the hosted app, books live only in the browser that made them.</p>
        <p>
          <a href="/library" onClick={navigate("/library")}>Go to your library</a>
        </p>
      </main>
    );
  }

  const activeColor = current ? colorOf.get(current.character) ?? 0 : 0;
  const generating = book?.status === "generating";
  const percentReady = book?.totalLines ? Math.round((book.readyLines / book.totalLines) * 100) : 0;

  const download = async () => {
    const out = await backend.downloadChapter(id, chapter);
    if (!out) return;
    const a = document.createElement("a");
    a.href = out.url;
    a.download = out.filename;
    a.click();
  };
  const share = async () => {
    await navigator.clipboard.writeText(location.href).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="player" style={{ "--light": `var(--c${activeColor})` } as React.CSSProperties}>
      <div className="stage-light" aria-hidden="true" />
      <header className="player-bar">
        <a className="back" href="/library" onClick={navigate("/library")}>Library</a>
        <div className="player-title">
          <strong>{book?.title ?? ""}</strong>
          {book && book.chapters.length > 1 && (
            <select aria-label="Chapter" value={chapter} onChange={(e) => void openChapter(Number(e.target.value), 0, state.playing)}>
              {book.chapters.map((c) => (
                <option key={c.number} value={c.number}>{c.title}</option>
              ))}
            </select>
          )}
        </div>
        <button type="button" className="ghost panel-toggle" aria-expanded={panel} onClick={() => setPanel(!panel)}>Cast</button>
      </header>

      <div className="player-body">
        <aside className={panel ? "rail open" : "rail"}>
          <section>
            <h2>Cast</h2>
            <ul className="cast">
              {book?.cast.map((c) => (
                <li key={c.name} data-on={c.name === current?.character || undefined} style={{ "--ink": `var(--c${c.color})` } as React.CSSProperties}>
                  <span className="avatar" aria-hidden="true">{initials(c.name)}</span>
                  <span className="cast-name">{c.name}</span>
                </li>
              ))}
            </ul>
          </section>
          {book && book.chapters.length > 1 && (
            <section>
              <h2>Contents</h2>
              <ol className="contents">
                {book.chapters.map((c) => (
                  <li key={c.number}>
                    <button type="button" data-on={c.number === chapter || undefined} onClick={() => void openChapter(c.number, 0, state.playing)}>
                      <span>{c.title}</span>
                      <span className="leader" aria-hidden="true" />
                      <span>{c.number}</span>
                    </button>
                  </li>
                ))}
              </ol>
            </section>
          )}
          {!sample && (
            <section className="rail-actions">
              <button type="button" className="ghost" onClick={() => void share()}>{copied ? "Link copied" : "Copy link"}</button>
              {lines.length > 0 && lines.every((l) => l.ready) && (
                <button type="button" className="ghost" onClick={() => void download()}>Save chapter as MP3</button>
              )}
            </section>
          )}
        </aside>

        <main className="script" ref={scriptEl}>
          {generating && engineStatus.state === "loading" && (
            <p className="notice" role="status">Fetching the voices{engineStatus.megabytes ? `, ${engineStatus.megabytes} MB` : ""}, the first time only: {engineStatus.percent}%</p>
          )}
          {engineStatus.state === "failed" && (
            <p className="notice error" role="alert">The voices could not start in this browser: {engineStatus.message}. Try a recent version of Chrome, Edge or Firefox.</p>
          )}
          {book?.status === "failed" && <p className="notice error" role="alert">{book.error}</p>}
          {lines.length === 0 && !book?.error && <div className="skeleton" aria-label="Loading the script">{Array.from({ length: 9 }, (_, i) => <span key={i} style={{ width: `${48 + ((i * 37) % 48)}%` }} />)}</div>}
          {lines.map((line, i) => {
            const previous = lines[i - 1];
            const showCue = !previous || previous.character !== line.character || !previous.isSpoken;
            return <ScriptLine key={line.seq} line={line} color={colorOf.get(line.character) ?? 0} showCue={showCue} isCurrent={line.seq === current?.seq} word={line.seq === current?.seq ? word : -1} onTap={tap} />;
          })}
        </main>
      </div>

      <footer className="transport">
        {lines.length > 0 && <Score lines={lines} cast={book?.cast ?? []} positionMs={state.positionMs} durationMs={state.durationMs} speaker={current?.character ?? ""} onSeek={seek} />}
        <div className="controls">
          <button type="button" className="play" aria-label={state.playing ? "Pause" : "Play"} onClick={() => engine.toggle()}>
            <span className={state.playing ? "icon pause" : "icon play-icon"} aria-hidden="true" />
          </button>
          <span className="time">
            {formatTime(state.positionMs)} <span className="of">of {generating ? "about " : ""}{formatTime(state.durationMs)}</span>
          </span>
          <span className="now" style={{ color: `var(--c${activeColor})` }}>{current?.character ?? ""}</span>
          <span className="status" role="status">
            {state.waiting ? "Waiting for this line" : generating ? `${percentReady}% generated` : ""}
          </span>
          <button type="button" className="rate" aria-label={`Playback speed, ${state.rate} times`} onClick={() => engine.cycleRate()}>{state.rate}×</button>
        </div>
      </footer>
    </div>
  );
}
