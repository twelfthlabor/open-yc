import { useRef, useState } from "react";
import type { Backend } from "../backend/api.ts";
import type { HostedBackend } from "../backend/hosted.ts";
import { go } from "../format.ts";

const MIN_CHARS = 200;

export function AddBook({ backend }: { backend: Backend }) {
  const [link, setLink] = useState("");
  const [text, setText] = useState("");
  const [pasting, setPasting] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [over, setOver] = useState(false);
  const [keyOpen, setKeyOpen] = useState(false);
  const [key, setKey] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const hosted = backend.mode === "hosted" ? (backend as HostedBackend) : null;
  const [hasKey, setHasKey] = useState(hosted?.hasAnthropicKey() ?? false);

  const run = async (label: string, work: () => Promise<string>) => {
    setBusy(label);
    setError("");
    try {
      go(`/f/${await work()}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work. Try again.");
      setBusy("");
    }
  };
  const addFile = (f?: File) => {
    if (f) void run(`Reading ${f.name}`, () => backend.addFile(f));
  };

  return (
    <section
      className="add"
      data-over={over || undefined}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        addFile(e.dataTransfer.files[0]);
      }}
    >
      <form
        className="add-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (link.trim()) void run("Fetching the story", () => backend.addLink(link));
        }}
      >
        <label htmlFor="story-link">A link from Wattpad, AO3, Reddit, Medium or Substack</label>
        <div className="joined">
          <input id="story-link" type="url" placeholder="https://" value={link} onChange={(e) => setLink(e.target.value)} disabled={Boolean(busy)} />
          <button type="submit" disabled={!link.trim() || Boolean(busy)}>Perform it</button>
        </div>
      </form>

      <div className="add-other">
        <button type="button" className="ghost" onClick={() => file.current?.click()} disabled={Boolean(busy)}>Choose a file</button>
        <input ref={file} type="file" hidden accept=".epub,.pdf,.docx,.txt" aria-label="Choose a file" onChange={(e) => addFile(e.target.files?.[0])} />
        <button type="button" className="ghost" aria-expanded={pasting} onClick={() => setPasting(!pasting)} disabled={Boolean(busy)}>Paste text</button>
        <span className="hint">or drop an epub, pdf, docx or txt here, up to 15 MB</span>
      </div>

      {pasting && (
        <form
          className="paste"
          onSubmit={(e) => {
            e.preventDefault();
            void run("Finding the cast", () => backend.addText(text));
          }}
        >
          <label htmlFor="story-text">Your story</label>
          <textarea id="story-text" rows={8} value={text} onChange={(e) => setText(e.target.value)} placeholder="Paste a chapter or the whole story" disabled={Boolean(busy)} />
          <div className="paste-foot">
            <span className="hint">{text.length < MIN_CHARS ? `${MIN_CHARS - text.length} more characters needed` : `${text.length.toLocaleString()} characters`}</span>
            <button type="submit" disabled={text.length < MIN_CHARS || Boolean(busy)}>Perform it</button>
          </div>
        </form>
      )}

      {busy && <p className="notice" role="status">{busy}</p>}
      {error && <p className="notice error" role="alert">{error}</p>}

      {hosted && (
        <div className="better">
          <button type="button" className="text-link" aria-expanded={keyOpen} onClick={() => setKeyOpen(!keyOpen)}>
            {hasKey ? "Better speaker detection is on" : "Get better speaker detection"}
          </button>
          {keyOpen && (
            <form
              className="key"
              onSubmit={(e) => {
                e.preventDefault();
                hosted.setAnthropicKey(key.trim() || null);
                setHasKey(Boolean(key.trim()));
                setKey("");
                setKeyOpen(false);
              }}
            >
              <p>Speakers are found by rules, which can mix people up in older or dialogue-heavy books. An Anthropic API key lets Claude check them. The key stays in this browser and goes only to Anthropic, and usage is billed to your account.</p>
              <div className="joined">
                <input type="password" autoComplete="off" aria-label="Anthropic API key" placeholder="sk-ant-..." value={key} onChange={(e) => setKey(e.target.value)} />
                <button type="submit">{key.trim() || !hasKey ? "Save key" : "Remove key"}</button>
              </div>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
