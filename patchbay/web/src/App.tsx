import { useEffect, useMemo, useRef, useState } from "react";
import sample from "../../tests/fixtures/stock.har?raw";
import { build, fixedValues, type Built } from "../../src/core/build.ts";
import { readHar, type Recording } from "../../src/core/har.ts";
import { readCsv } from "../../src/core/csv.ts";
import { pageData, parsePage } from "../../src/core/html.ts";
import { envName } from "../../src/core/run.ts";
import type { Json } from "../../src/core/types.ts";
import { Panel } from "./Panel.tsx";

interface Choice {
  /** The name to ask for it by, or null when it stays as recorded. */
  name: string | null;
}
interface Work {
  rec: Recording;
  label: string;
  isSample: boolean;
  request: number;
  choices: Record<string, Choice>;
  name: string;
  about: string;
  effect: "read" | "write";
}

const attempt = <T,>(make: () => T): { value: T; error: null } | { value: null; error: string } => {
  try {
    return { value: make(), error: null };
  } catch (error) {
    return { value: null, error: (error as Error).message };
  }
};

function start(text: string, label: string, isSample = false): Work {
  const rec = readHar(text);
  const { request, tool } = build(rec, { name: "tool" });
  return { rec, label, isSample, request: request.number, choices: isSample ? { "query=lamp": { name: "query" } } : {}, name: isSample ? "find_stock" : "my_tool", about: isSample ? "Search Harbor Supply's stock" : "", effect: isSample ? "read" : tool.effect };
}

const Answer = ({ data }: { data: Json }) => <pre tabIndex={0}>{JSON.stringify(data, null, 2).slice(0, 6000)}</pre>;

export function App() {
  const [work, setWork] = useState(() => start(sample, "Harbor Supply, a made-up supplier with no API", true));
  const [problem, setProblem] = useState("");
  const [over, setOver] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const change = (next: Partial<Work>) => setWork((w) => ({ ...w, ...next }));

  const open = async (picked: File | undefined) => {
    if (!picked) return;
    try {
      setWork(start(await picked.text(), picked.name));
      setProblem("");
    } catch (error) {
      setProblem((error as Error).message);
    }
  };

  useEffect(() => {
    let depth = 0;
    const on = (type: string, act: (e: DragEvent) => void) => {
      const listen = (e: Event) => {
        e.preventDefault();
        act(e as DragEvent);
      };
      window.addEventListener(type, listen);
      return () => window.removeEventListener(type, listen);
    };
    const off = [on("dragenter", () => setOver(++depth > 0)), on("dragleave", () => setOver(--depth > 0)), on("dragover", () => {}), on("drop", (e) => {
      depth = 0;
      setOver(false);
      void open(e.dataTransfer?.files[0]);
    })];
    return () => off.forEach((f) => f());
  }, []);

  /** Everything the chosen request sends the same way each time: the things you could be asked for. */
  const plain = useMemo(() => attempt(() => build(work.rec, { name: "tool", request: work.request })), [work.rec, work.request]);
  const values = useMemo(() => (plain.value ? fixedValues(plain.value.tool) : []), [plain]);
  const built = useMemo(() => attempt((): Built => {
    const inputs: Record<string, string> = {};
    for (const v of values) {
      const name = work.choices[`${v.key}=${v.value}`]?.name;
      if (name === null || name === undefined) continue;
      if (name in inputs) throw new Error(`Two values are both called "${name}". Give one another name.`);
      inputs[name] = v.value;
    }
    return build(work.rec, { name: work.name, description: work.about, request: work.request, effect: work.effect, inputs });
  }), [work, values]);

  const chosen = work.rec.exchanges.find((e) => e.number === work.request)!;
  const answer = useMemo((): Json => {
    const { json, kind, text } = chosen.response;
    if (json !== undefined) return json;
    if (kind === "csv") return { rows: readCsv(text).rows };
    const made = plain.value?.tool.answer;
    return pageData(parsePage(text), made?.type === "tables" ? made.tables : null);
  }, [chosen, plain]);

  const tool = built.value?.tool;
  const last = useRef(plain.value?.tool);
  if (tool) last.current = tool;
  const config = tool && JSON.stringify({ mcpServers: { patchbay: { command: "node", args: ["PATCHBAY_FOLDER/src/cli.ts", "mcp", `${tool.name}.tool.json`], ...(tool.secrets.length && { env: Object.fromEntries(tool.secrets.map((s) => [envName(tool, s.name), ""])) }) } } }, null, 2);

  const save = () => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([`${JSON.stringify(tool, null, 2)}\n`], { type: "application/json" }));
    link.download = `${tool!.name}.tool.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  };

  return (
    <>
      <main>
        <div className="hero">
          <div className="pitch">
            <p className="mark"><svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="8" cy="9" r="5" /><circle cx="24" cy="23" r="5" /><path d="M8 9C8 26 24 6 24 23" /></svg>patchbay</p>
            <h1>Use a website once. Your agent can do it from then on.</h1>
            <p className="lede">Record yourself doing a task in the browser. patchbay works out which requests did it and what each one needs, and gives you a tool that programs and agents can call. No model and no key.</p>
            <div className="open">
              <button className="primary" onClick={() => file.current!.click()}>Open a recording</button>
              <input ref={file} type="file" accept=".har,application/json" hidden onChange={(e) => {
                void open(e.target.files?.[0]);
                e.target.value = "";
              }} />
              <p>or drop a HAR file on this page. It is read here in your browser and sent nowhere.</p>
            </div>
            <details>
              <summary>How to make a recording</summary>
              <ol>
                <li>Open the site signed out, then open your browser's dev tools and choose Network. Tick "Preserve log".</li>
                <li>Sign in and do the task once, typing something you will recognise.</li>
                <li>Use the export button in the Network toolbar to save a HAR file.</li>
              </ol>
              <p>A HAR file can hold your password and cookies, so don't share it. The tool patchbay makes from it does not contain them.</p>
            </details>
            {problem && <p className="problem" role="alert">{problem}</p>}
          </div>

          <section className="wiring" aria-labelledby="wiring">
            <h2 id="wiring">{work.isSample ? "A sample: " : ""}{work.label}</h2>
            {last.current && <Panel key={work.label} tool={last.current} gives={JSON.stringify(answer).slice(0, 400)} />}
            <p className="key"><span className="input">You give it</span><span className="secret">Your secrets</span><span className="site">Read from the site on each run</span></p>
          </section>
        </div>

        <div className="bench">
          <section>
            <h2>Which request has the answer?</h2>
            <div className="requests">
              {work.rec.exchanges.map((e) => (
                <label key={e.number}>
                  <input type="radio" name="request" checked={e.number === work.request} onChange={() => change({ request: e.number })} />
                  <span>{e.method} {e.url.pathname}{e.url.search}</span>
                </label>
              ))}
            </div>
            <h2>What should it ask for each time?</h2>
            {values.length === 0 && <p>{plain.error ?? "This request sends nothing you could change."}</p>}
            <ul className="values">
              {values.map((v) => {
                const id = `${v.key}=${v.value}`;
                const name = work.choices[id]?.name ?? null;
                const set = (next: string | null) => change({ choices: { ...work.choices, [id]: { name: next } } });
                return (
                  <li key={id}>
                    <label>
                      <input type="checkbox" checked={name !== null} onChange={(e) => set(e.target.checked ? v.key.replace(/[^\w-]+/g, "_").replace(/^[^A-Za-z]+/, "") || "value" : null)} />
                      <span>{v.key}: <q>{v.value.slice(0, 80)}</q></span>
                    </label>
                    {name !== null && <label className="field">Call it <input value={name} onChange={(e) => set(e.target.value)} /></label>}
                  </li>
                );
              })}
            </ul>
          </section>

          <section>
            <h2>What came back in the recording</h2>
            {chosen.response.kind === "csv" && !chosen.response.text ? <p>A file. Your browser saved it without recording what was in it. The tool will return its rows.</p> : <Answer data={answer} />}
          </section>
        </div>

        <section className="finish">
          <h2>Take it with you</h2>
          <div className="fields">
            <label className="field">Name <input value={work.name} onChange={(e) => change({ name: e.target.value })} /></label>
            <label className="field wide">What it does, for the agent <input value={work.about} onChange={(e) => change({ about: e.target.value })} /></label>
            <label className="field">On the site, it <select value={work.effect} onChange={(e) => change({ effect: e.target.value as Work["effect"] })}><option value="read">only looks things up</option><option value="write">changes something</option></select></label>
          </div>
          {built.error && <p className="problem" role="alert">{built.error}</p>}
          {built.value && built.value.notes.length > 0 && <ul className="notes">{built.value.notes.filter((n) => !n.startsWith("Marked as")).map((n) => <li key={n}>{n}</li>)}</ul>}
          <button className="primary" disabled={!tool} onClick={save}>Download the tool</button>
          {config && (
            <details>
              <summary>Give it to an agent</summary>
              <p>Clone the patchbay folder, then add this to your agent's MCP settings. Put your own path in place of PATCHBAY_FOLDER{tool!.secrets.length ? " and fill in the secrets" : ""}.</p>
              <pre tabIndex={0}>{config}</pre>
            </details>
          )}
        </section>
      </main>

      <footer>
        <p>Use it on sites where you have an account and automation is allowed. An open-source rebuild of the product category that <a href="https://www.ycombinator.com/companies/pomerado">Pomerado</a> (YC F26) works in, not affiliated with it. <a href="https://github.com/twelfthlabor/open-yc/tree/main/patchbay">Source and docs</a></p>
      </footer>
      {over && <div className="drop">Drop the recording to open it</div>}
    </>
  );
}
