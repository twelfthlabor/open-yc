import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Tool } from "../../src/core/types.ts";
import { sockets, type Kind } from "./slots.ts";

interface Cable {
  key: string;
  kind: Kind;
  step: number;
  d: string;
}

const BEAT = 850;

/** The tool as a patch bay: a cable for every value, from where it comes from to where it goes. */
export function Panel({ tool, gives }: { tool: Tool; gives: string }) {
  const panel = useRef<HTMLDivElement>(null);
  const [cables, setCables] = useState<Cable[]>([]);
  /** The step being replayed. It plays once when the page opens, and rests past the last one. */
  const [at, setAt] = useState(() => (matchMedia("(prefers-reduced-motion: reduce)").matches ? Infinity : -1));
  const steps = useMemo(() => tool.steps.map((step, i) => ({ step, sockets: sockets(tool, i) })), [tool]);
  const sources = [...tool.inputs.map((i) => ({ jack: `input.${i.name}`, name: i.name, kind: "input" as const, about: `like ${JSON.stringify(i.example)}` })), ...tool.secrets.map((s) => ({ jack: `secret.${s.name}`, name: s.name, kind: "secret" as const, about: s.optional ? "secret, only if needed" : "secret" }))];

  const playing = at <= tool.steps.length;
  useEffect(() => {
    if (!playing) return;
    const timer = setTimeout(() => setAt(at + 1), BEAT);
    return () => clearTimeout(timer);
  }, [at, playing]);

  useLayoutEffect(() => {
    const root = panel.current!;
    const draw = () => {
      const box = root.getBoundingClientRect();
      const middle = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2 - box.left, y: r.top + r.height / 2 - box.top };
      };
      const find = (name: string, value: string) => root.querySelector(`[data-${name}="${CSS.escape(value)}"]`);
      setCables(steps.flatMap((s, step) => s.sockets.map((socket) => ({ step, socket }))).flatMap(({ step, socket }) => {
        const from = find("jack", socket.from);
        const to = find("socket", socket.id);
        if (!from || !to) return [];
        const a = middle(from);
        const b = middle(to);
        const site = socket.kind === "site";
        // Cables hang: from a source they sag on the way across, and between steps they loop out to the left.
        const reach = site ? -34 - Math.min(60, Math.abs(b.y - a.y) / 5) : (b.x - a.x) / 2;
        const d = site ? `M${a.x} ${a.y}C${a.x + reach} ${a.y} ${b.x + reach} ${b.y} ${b.x} ${b.y}` : `M${a.x} ${a.y}C${a.x + reach} ${a.y + 34} ${b.x - reach} ${b.y + 34} ${b.x} ${b.y}`;
        return [{ key: socket.id, kind: socket.kind, step, d }];
      }));
    };
    draw();
    const watch = new ResizeObserver(draw);
    watch.observe(root);
    document.fonts.ready.then(draw, () => {});
    return () => watch.disconnect();
  }, [steps]);

  return (
    <div className="panel" ref={panel}>
      <div className="sources">
        <h3>You provide</h3>
        {sources.length === 0 && <p className="none">Nothing. It runs the same way every time.</p>}
        <ul>
          {sources.map((s) => (
            <li key={s.jack}>
              <span className="plate">{s.name}<small>{s.about}</small></span>
              <i className={`hole ${s.kind}`} data-jack={s.jack} />
            </li>
          ))}
        </ul>
      </div>
      <ol className="steps">
        {steps.map(({ step, sockets: wired }, i) => (
          <li key={step.id} className={i === at ? "now" : playing && i > at ? "later" : ""}>
            <p className="request"><b>{i + 1}</b> <span>{step.method} {step.path.replace(/\{\{input\.([^}]+)\}\}/g, "[$1]")}</span></p>
            {(wired.length > 0 || step.takes.length > 0) && (
              <ul>
                {wired.map((s) => <li key={s.id}><i className={`hole ${s.kind}`} data-socket={s.id} />{s.label}<small>{s.says}</small></li>)}
                {step.takes.map((t) => <li key={t.name}><i className="hole site" data-jack={`${step.id}.${t.name}`} />{t.name}<small>read from the answer</small></li>)}
              </ul>
            )}
          </li>
        ))}
      </ol>
      <div className={`gives ${at >= tool.steps.length ? "came" : ""}`}>
        <h3>It gives back</h3>
        <code>{gives}</code>
        <button disabled={playing} onClick={() => setAt(0)}>Replay it</button>
      </div>
      <svg className="cables" aria-hidden="true">
        {cables.map((c) => (
          <g key={c.key} className={c.kind}>
            <path className="shade" d={c.d} pathLength={1} />
            <path d={c.d} pathLength={1} />
            <path className="shine" d={c.d} pathLength={1} />
            {c.step === at && <path className="signal" d={c.d} pathLength={1} />}
          </g>
        ))}
      </svg>
    </div>
  );
}
