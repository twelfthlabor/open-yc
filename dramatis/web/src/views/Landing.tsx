import { useEffect, useRef, useState } from "react";
import { sampleIndex, samples, type Backend, type SampleIndexEntry } from "../backend/api.ts";
import { formatTime, navigate } from "../format.ts";
import type { CastMember, Line } from "../../../src/core/types.ts";
import { AddBook } from "./AddBook.tsx";

/** The playbill: tap a character and they speak their first line. */
function Playbill({ sample }: { sample: SampleIndexEntry }) {
  const [cast, setCast] = useState<CastMember[]>([]);
  const [lines, setLines] = useState<Line[]>([]);
  const [speaking, setSpeaking] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    void samples.book(sample.id).then((b) => setCast(b?.cast ?? []));
    void samples.transcript(sample.id).then((t) => setLines(t.lines));
    return () => audio.current?.pause();
  }, [sample.id]);

  const speak = (name: string) => {
    const line = lines.find((l) => l.character === name && (l.isSpoken || name === "Narrator") && l.text.length > 12 && l.role === "story");
    if (!line) return;
    audio.current?.pause();
    const a = new Audio(samples.segmentUrl(sample.id, line.seq));
    audio.current = a;
    setSpeaking(name);
    a.onended = () => setSpeaking(null);
    void a.play().catch(() => setSpeaking(null));
  };
  const heard = speaking ? lines.find((l) => l.character === speaking && (l.isSpoken || speaking === "Narrator") && l.text.length > 12 && l.role === "story") : null;

  return (
    <article className="playbill">
      <h3>{sample.title}</h3>
      <p className="byline">{sample.author}, in {formatTime(sample.durationMs)}</p>
      <ul className="bill-cast">
        {cast.filter((c) => lines.some((l) => l.character === c.name)).map((c) => (
          <li key={c.name}>
            <button type="button" aria-pressed={speaking === c.name} onClick={() => speak(c.name)} style={{ "--ink": `var(--c${c.color})` } as React.CSSProperties}>
              {c.name}
            </button>
          </li>
        ))}
      </ul>
      <p className="bill-line" aria-live="polite">{heard ? `“${heard.text}”` : "Tap a name to hear them."}</p>
      <a className="button" href={`/f/${sample.id}`} onClick={navigate(`/f/${sample.id}`)}>Listen to the scene</a>
    </article>
  );
}

export function Landing({ backend }: { backend: Backend }) {
  const [list, setList] = useState<SampleIndexEntry[]>([]);
  useEffect(() => {
    void sampleIndex().then(setList).catch(() => setList([]));
    document.title = "dramatis: every voice in your story";
  }, []);
  return (
    <main className="landing">
      <section className="hero">
        <h1 className="bill-title">
          <span style={{ "--w": 150, "--ink": "var(--c1)" } as React.CSSProperties}>Every</span>
          <span style={{ "--w": 62, "--ink": "var(--c0)" } as React.CSSProperties}>character</span>
          <span style={{ "--w": 118, "--ink": "var(--c2)" } as React.CSSProperties}>in your</span>
          <span style={{ "--w": 50, "--ink": "var(--c3)" } as React.CSSProperties}>story, with</span>
          <span style={{ "--w": 100, "--ink": "var(--c4)" } as React.CSSProperties}>their own</span>
          <span style={{ "--w": 150, "--ink": "var(--c0)" } as React.CSSProperties}>voice</span>
        </h1>
        <div className="hero-side">
          <p className="lede">Give dramatis a book, a fanfic or a story from a link. It finds who is speaking, casts a voice for each of them, and starts performing within seconds.</p>
          <AddBook backend={backend} />
        </div>
      </section>

      {list.length > 0 && (
        <section className="bills" aria-label="Scenes to try">
          <h2 className="display small">Tonight’s scenes</h2>
          <div className="bill-grid">
            {list.map((s) => <Playbill key={s.id} sample={s} />)}
          </div>
        </section>
      )}

      <section className="how">
        <h2 className="display small">How it works</h2>
        <ol>
          <li><strong>It reads the script.</strong> Narration and speech are separated, and each line of speech goes to the character saying it.</li>
          <li><strong>It casts the parts.</strong> Each character gets a voice of their own, and the narrator keeps theirs.</li>
          <li><strong>It performs as it goes.</strong> The audio starts right away and is made just ahead of wherever you are listening.</li>
        </ol>
      </section>

      <footer className="foot">
        <p>Free and open source under the MIT license. {backend.mode === "hosted" ? "Your stories and audio stay in this browser. Links pass through one small service that reads the page and keeps nothing." : "Your stories stay on this server."}</p>
        <p>Not affiliated with Audora. <a href="https://github.com/twelfthlabor/open-yc/tree/main/dramatis">Source on GitHub</a></p>
      </footer>
    </main>
  );
}
