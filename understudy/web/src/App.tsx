import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SAMPLES } from "./samples.ts";
import { VENDOR_VIEWS, VendorView } from "./VendorViews.tsx";

type Json = any;

interface SimInfo {
  name: string;
  title: string;
  port: number;
  baseUrl: string;
  connect: string;
  scenario: string;
  scenarios: Record<string, string>;
  clock: string;
  calls: number;
  events: number;
  tables: Record<string, number>;
  network: Record<string, Rule>;
  faults: { revoke_credentials?: boolean; duplicate_webhooks?: number; page_cap?: number; rate_limits?: "real" | "off" };
  rateLimit: string;
  snapshots: { id: string; label: string; at: string }[];
  forwards: string[];
}

interface Rule {
  delay_ms?: number;
  jitter_ms?: number;
  reject?: { rate?: number; on_calls?: number[]; status?: number; retry_after?: number };
}

interface Call {
  seq: number;
  at: number;
  method: string;
  path: string;
  query: string;
  body: Json;
  status: number;
  response: Json;
  ms: number;
  fault?: string;
}

interface OutEvent {
  seq: number;
  at: number;
  type: string;
  data: Json;
  deliveries: { url: string; status: number | string; error?: string }[];
}

const TABS = ["Calls", "State", "Events", "Faults", "Snapshots", "Checks"] as const;
// The vendor-look view (Workspace, Dashboard, Repository) comes first for vendors that have one.
type Tab = (typeof TABS)[number] | "View";
const tabsFor = (sim: string): Tab[] => (VENDOR_VIEWS[sim] ? ["View", ...TABS] : [...TABS]);

async function api<T = Json>(path: string, method = "GET", body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await r.json();
  if (!r.ok) throw new Error(data?.error ?? `HTTP ${r.status}`);
  return data;
}

function recall(key: string): string | undefined {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage can be blocked; the dashboard works without it.
  }
}

const pretty = (v: Json) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

/** Which simulator and tab to show: from the address (#slack/calls), else the last one used. */
function place(): { sim: string; tab: Tab } {
  const [sim, tab] = location.hash.slice(1).split("/");
  return {
    sim: sim || recall("understudy.sim") || "stripe",
    tab: (["View", ...TABS] as Tab[]).find((t) => t.toLowerCase() === tab) ?? (recall("understudy.tab") as Tab) ?? "Calls",
  };
}

function useStream(onMessage: () => void) {
  const ref = useRef(onMessage);
  ref.current = onMessage;
  const [live, setLive] = useState(false);
  useEffect(() => {
    const es = new EventSource("/api/stream");
    es.onopen = () => setLive(true);
    es.onerror = () => setLive(false);
    es.onmessage = () => ref.current();
    return () => es.close();
  }, []);
  return live;
}

export function App() {
  const [sims, setSims] = useState<SimInfo[]>([]);
  const [{ sim: current, tab }, setPlace] = useState(place);
  const [find, setFind] = useState("");
  const [tick, setTick] = useState(0);
  const [error, setError] = useState<string>();
  const timer = useRef<number | undefined>(undefined);

  const refresh = useCallback(() => {
    api<SimInfo[]>("/sims")
      .then((s) => {
        setSims(s);
        setError(undefined);
      })
      .catch(() => setError("Can't reach the understudy server. Is `understudy run` still going?"));
  }, []);

  useEffect(refresh, [refresh]);
  useEffect(() => {
    const moved = () => setPlace(place());
    addEventListener("hashchange", moved);
    return () => removeEventListener("hashchange", moved);
  }, []);
  // Throttle, not debounce: under nonstop traffic the view still repaints every 200 ms.
  const live = useStream(() => {
    if (timer.current !== undefined) return;
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      refresh();
      setTick((t) => t + 1);
    }, 200);
  });

  const sim = sims.find((s) => s.name === current) ?? sims[0];
  // A remembered "View" tab falls back to Calls on a simulator without a vendor view.
  const shownTab: Tab = sim && tab === "View" && !VENDOR_VIEWS[sim.name] ? "Calls" : tab;
  const go = (name: string, t: Tab) => {
    remember("understudy.sim", name);
    remember("understudy.tab", t);
    location.hash = `${name}/${t.toLowerCase()}`;
  };
  const found = sims.filter((s) => s.title.toLowerCase().includes(find.trim().toLowerCase()));

  return (
    <div className="shell">
      <aside className="rail">
        <div className="brand">
          <img src="/favicon.svg" alt="" width={28} height={28} />
          <div>
            <strong>understudy</strong>
            <span className={live ? "live on" : "live"}>{live ? "Live" : "Reconnecting"}</span>
          </div>
        </div>
        <input type="search" placeholder="Find a simulator" aria-label="Find a simulator" value={find} onChange={(e) => setFind(e.target.value)} />
        <nav aria-label="Simulators">
          {!found.length && !!sims.length && <p className="hint">No simulator has that name.</p>}
          {found.map((s) => (
            <button key={s.name} className={s === sim ? "sim active" : "sim"} onClick={() => go(s.name, tab)} aria-current={s === sim ? "page" : undefined}>
              <span className="sim-title">{s.title}</span>
              <span className="sim-meta">
                port {s.port}, {s.calls} {s.calls === 1 ? "call" : "calls"}
              </span>
            </button>
          ))}
        </nav>
        <button className="ghost small reset-all" onClick={() => api("/reset", "POST", {}).then(refresh, (e: Error) => setError(e.message))}>
          Reset all simulators
        </button>
      </aside>

      <main>
        {error && (
          <p className="banner" role="alert">
            {error}
          </p>
        )}
        {sim ? (
          <>
            <Stage sim={sim} onChange={refresh} onError={setError} />
            <div className="tabs" role="tablist">
              {tabsFor(sim.name).map((t) => (
                <button key={t} role="tab" aria-selected={t === shownTab} className={t === shownTab ? "tab active" : "tab"} onClick={() => go(sim.name, t)}>
                  {t === "View" ? VENDOR_VIEWS[sim.name] : t}
                  {t === "Calls" && sim.calls > 0 && <span className="count">{sim.calls}</span>}
                  {t === "Events" && sim.events > 0 && <span className="count">{sim.events}</span>}
                  {t === "Faults" && Object.keys(sim.network).length > 0 && <span className="count fault">{Object.keys(sim.network).length}</span>}
                </button>
              ))}
            </div>
            <section className={shownTab === "View" ? "panel vendor" : "panel"} role="tabpanel">
              {shownTab === "View" && <VendorView sim={sim} tick={tick} onError={setError} />}
              {shownTab === "Calls" && <Calls sim={sim} tick={tick} />}
              {shownTab === "State" && <StateView sim={sim} tick={tick} />}
              {shownTab === "Events" && <Events sim={sim} tick={tick} />}
              {shownTab === "Faults" && <Faults sim={sim} onChange={refresh} onError={setError} />}
              {shownTab === "Snapshots" && <Snapshots sim={sim} onChange={refresh} onError={setError} />}
              {shownTab === "Checks" && <Checks sim={sim} sims={sims} />}
            </section>
          </>
        ) : (
          !error && <p className="empty">Loading simulators…</p>
        )}
      </main>
    </div>
  );
}

// ---------- the stage: where to point your code, the scenario and the clock ----------

const JUMPS: [string, string][] = [
  ["+1 hour", "1h"],
  ["+1 day", "1d"],
  ["+1 week", "7d"],
  ["+31 days", "31d"],
];

function Stage({ sim, onChange, onError }: { sim: SimInfo; onChange: () => void; onError: (e?: string) => void }) {
  const [copied, setCopied] = useState(false);
  const [scenario, setScenario] = useState(sim.scenario);
  useEffect(() => setScenario(sim.scenario), [sim.scenario, sim.name]);
  const clock = new Date(sim.clock);
  const run = (p: Promise<unknown>) =>
    p.then(
      () => {
        onError(undefined);
        onChange();
      },
      (e: Error) => onError(e.message),
    );

  return (
    <header className="stage">
      <div className="connect">
        <h1>{sim.title}</h1>
        <p className="base">
          Point your code at <code>{sim.baseUrl}</code>
        </p>
        <div className="snippet">
          <code>{sim.connect}</code>
          <button
            className="ghost small"
            onClick={() =>
              navigator.clipboard?.writeText(sim.connect).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              })
            }
          >
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <div className="scenario">
          <label>
            Scenario
            <select value={scenario} onChange={(e) => setScenario(e.target.value)}>
              {Object.keys(sim.scenarios).map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
          <button onClick={() => run(api(`/sims/${sim.name}/reset`, "POST", { scenario }))}>{scenario === sim.scenario ? "Reset" : "Load scenario"}</button>
        </div>
        <p className="hint">{sim.scenarios[scenario]}</p>
      </div>
      <div className="clock" aria-label="Simulated clock">
        <p className="clock-label">Simulated time</p>
        <p className="clock-date">{clock.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}</p>
        <p className="clock-time">
          {clock.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", timeZone: "UTC", hour12: false })}
          <span> UTC</span>
        </p>
        <div className="jumps">
          {JUMPS.map(([label, d]) => (
            <button key={d} className="ghost small" onClick={() => run(api(`/sims/${sim.name}/clock`, "POST", { advance: d }))}>
              {label}
            </button>
          ))}
        </div>
      </div>
    </header>
  );
}

// ---------- calls ----------

const statusClass = (s: number) => (s >= 500 ? "st err" : s >= 400 ? "st warn" : "st ok");

function Calls({ sim, tick }: { sim: SimInfo; tick: number }) {
  const [calls, setCalls] = useState<Call[]>([]);
  const [open, setOpen] = useState<number>();
  const [filter, setFilter] = useState("");
  useEffect(() => {
    api<Call[]>(`/sims/${sim.name}/calls?limit=500`).then(setCalls, () => {});
  }, [sim.name, tick]);
  const shown = useMemo(() => {
    const f = filter.toLowerCase();
    return calls.filter((c) => !f || `${c.method} ${c.path} ${c.status}`.toLowerCase().includes(f)).reverse();
  }, [calls, filter]);
  const sel = shown.find((c) => c.seq === open) ?? shown[0];

  if (!calls.length) {
    return (
      <>
        <Send key={sim.name} sim={sim} onSent={() => {}} />
        <p className="empty">
          No calls yet. Run your code or agent against <code>{sim.baseUrl}</code> and each request shows up here as it happens.
        </p>
      </>
    );
  }
  return (
    <>
    <Send key={sim.name} sim={sim} onSent={() => setOpen(undefined)} />
    <div className="split">
      <div className="list">
        <input className="filter" placeholder="Filter by method, path or status" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter calls" />
        <ol className="calls">
          {shown.map((c) => (
            <li key={c.seq}>
              <button className={c === sel ? "call active" : "call"} onClick={() => setOpen(c.seq)}>
                <span className="seq">{c.seq}</span>
                <span className="method">{c.method}</span>
                <span className="path">{c.path}</span>
                <span className={statusClass(c.status)}>{c.status}</span>
                {c.fault && <span className="tag fault">{c.fault.startsWith("rejected") ? "injected" : "slowed"}</span>}
              </button>
            </li>
          ))}
        </ol>
      </div>
      {sel && (
        <div className="detail">
          <h2>
            {sel.method} {sel.path}
            {sel.query && <span className="query">?{decodeURIComponent(sel.query)}</span>}
          </h2>
          <p className="meta">
            <span className={statusClass(sel.status)}>{sel.status}</span> in {sel.ms} ms, at {new Date(sel.at).toISOString().replace("T", " ").slice(0, 19)} simulated
          </p>
          {sel.fault && <p className="fault-note">The network profile {sel.fault}.</p>}
          <h3>Request</h3>
          <pre tabIndex={0}>{sel.body && Object.keys(sel.body).length ? pretty(sel.body) : "No body"}</pre>
          <h3>Response</h3>
          <pre tabIndex={0}>{pretty(sel.response)}</pre>
        </div>
      )}
    </div>
    </>
  );
}

/** Sends one request to the simulator by hand, starting from one that works. */
function Send({ sim, onSent }: { sim: SimInfo; onSent: () => void }) {
  const sample = SAMPLES[sim.name];
  const [method, setMethod] = useState(sample?.method ?? "GET");
  const [target, setTarget] = useState(sample?.path ?? "/");
  const [body, setBody] = useState(sample?.body ?? "");
  if (!sample) return null;
  const send = async () => {
    const [path, query] = target.split("?");
    // The vendor's own error is an answer too: it shows up in the list like any other call.
    await api(`/sims/${sim.name}/act`, "POST", { method, path, query: Object.fromEntries(new URLSearchParams(query)), headers: sample.headers, raw: method === "GET" ? "" : body }).catch(() => {});
    onSent();
  };
  return (
    <form
      className="send"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <div className="send-line">
        <select aria-label="Method" value={method} onChange={(e) => setMethod(e.target.value)}>
          {["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
        <input aria-label="Path" value={target} onChange={(e) => setTarget(e.target.value)} spellCheck={false} />
        <button type="submit">Send request</button>
      </div>
      {method !== "GET" && <textarea aria-label="Request body" rows={Math.min(6, Math.max(2, body.split("\n").length))} value={body} onChange={(e) => setBody(e.target.value)} spellCheck={false} />}
    </form>
  );
}

// ---------- state ----------

function summarize(r: Json) {
  const bits = [r.email, r.name, r.title, r.text, r.status, r.state, typeof r.amount === "number" ? `${(r.amount / 100).toFixed(2)} ${r.currency ?? ""}` : undefined, r.type];
  return bits
    .filter((b) => b !== undefined && b !== null && b !== "")
    .slice(0, 3)
    .join(", ");
}

function StateView({ sim, tick }: { sim: SimInfo; tick: number }) {
  const tables = Object.entries(sim.tables).sort();
  const [table, setTable] = useState<string>();
  const [rows, setRows] = useState<Record<string, Json>>({});
  const [q, setQ] = useState("");
  const name = table && sim.tables[table] !== undefined ? table : tables[0]?.[0];
  useEffect(() => {
    if (name) api(`/sims/${sim.name}/state?table=${encodeURIComponent(name)}`).then(setRows, () => {});
  }, [sim.name, name, tick]);
  if (!tables.length) return <p className="empty">This scenario starts empty. Records appear here as your code creates them.</p>;
  const list = Object.values(rows)
    .reverse()
    .filter((r) => !q || JSON.stringify(r).toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="split">
      <ul className="tables">
        {tables.map(([t, n]) => (
          <li key={t}>
            <button className={t === name ? "tbl active" : "tbl"} onClick={() => setTable(t)}>
              {t.replace(/_/g, " ")} <span className="n">{n}</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="detail">
        <input className="filter" placeholder={`Search ${name?.replace(/_/g, " ")}`} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search records" />
        {list.map((r) => (
          <details key={r.id} className="record">
            <summary>
              <code>{r.id}</code> <span className="hint">{summarize(r)}</span>
            </summary>
            <pre tabIndex={0}>{pretty(r)}</pre>
          </details>
        ))}
        {!list.length && <p className="empty">Nothing matches.</p>}
      </div>
    </div>
  );
}

// ---------- events ----------

function Events({ sim, tick }: { sim: SimInfo; tick: number }) {
  const [events, setEvents] = useState<OutEvent[]>([]);
  useEffect(() => {
    api<OutEvent[]>(`/sims/${sim.name}/events`).then(setEvents, () => {});
  }, [sim.name, tick]);
  if (!events.length) {
    return (
      <p className="empty">
        Nothing sent yet. The webhooks and events {sim.title} would send appear here with the result of each delivery. To receive them, start with <code>--forward {sim.name}=http://localhost:3000/hook</code>
        {sim.name === "stripe" ? " or create a webhook endpoint through the API." : "."}
      </p>
    );
  }
  return (
    <ol className="events">
      {[...events].reverse().map((e) => (
        <li key={e.seq}>
          <details>
            <summary>
              <span className="seq">{e.seq}</span>
              <span className="etype">{e.type}</span>
              <span className="deliveries">
                {e.deliveries.length === 0 ? (
                  <span className="hint">recorded, no receivers</span>
                ) : (
                  e.deliveries.map((d, i) => (
                    <span key={i} className={typeof d.status === "number" && d.status < 300 ? "st ok" : d.status === "pending" ? "st" : "st err"} title={`${d.url}${d.error ? `: ${d.error}` : ""}`}>
                      {d.status}
                    </span>
                  ))
                )}
              </span>
            </summary>
            <pre tabIndex={0}>{pretty(e.data)}</pre>
          </details>
        </li>
      ))}
    </ol>
  );
}

// ---------- faults ----------

interface Row {
  method: string;
  path: string;
  delay: string;
  jitter: string;
  status: string;
  onCalls: string;
  rate: string;
  retryAfter: string;
}

const blank: Row = { method: "*", path: "", delay: "", jitter: "", status: "", onCalls: "", rate: "", retryAfter: "" };

function toRows(net: Record<string, Rule>): Row[] {
  return Object.entries(net).map(([k, r]) => {
    const [method, path = "*"] = k.split(/\s+/, 2);
    return {
      method,
      path: path === "*" ? "" : path,
      delay: r.delay_ms ? String(r.delay_ms) : "",
      jitter: r.jitter_ms ? String(r.jitter_ms) : "",
      status: r.reject?.status ? String(r.reject.status) : "",
      onCalls: r.reject?.on_calls?.join(", ") ?? "",
      rate: r.reject?.rate !== undefined ? String(r.reject.rate * 100) : "",
      retryAfter: r.reject?.retry_after !== undefined ? String(r.reject.retry_after) : "",
    };
  });
}

function toProfile(rows: Row[]): Record<string, Rule> {
  const out: Record<string, Rule> = {};
  for (const r of rows) {
    const rule: Rule = {};
    if (r.delay) rule.delay_ms = Number(r.delay);
    if (r.jitter) rule.jitter_ms = Number(r.jitter);
    if (r.status || r.onCalls || r.rate) {
      rule.reject = { status: Number(r.status || 503) };
      if (r.onCalls) rule.reject.on_calls = r.onCalls.split(/[\s,]+/).filter(Boolean).map(Number);
      if (r.rate) rule.reject.rate = Number(r.rate) / 100;
      if (r.retryAfter) rule.reject.retry_after = Number(r.retryAfter);
    }
    out[`${r.method} ${r.path || "*"}`] = rule;
  }
  return out;
}

const PRESETS: Record<string, (sim: string) => Row> = {
  "Rate limit the next call": (s) => ({ ...blank, status: s === "github" ? "403" : "429", onCalls: "1", retryAfter: "1" }),
  "Slow everything by 2 s": () => ({ ...blank, delay: "2000", jitter: "500" }),
  "Fail 1 in 5 with a 503": () => ({ ...blank, status: "503", rate: "20" }),
};

function Faults({ sim, onChange, onError }: { sim: SimInfo; onChange: () => void; onError: (e?: string) => void }) {
  const [rows, setRows] = useState<Row[]>(() => toRows(sim.network));
  const [saved, setSaved] = useState(false);
  const netKey = JSON.stringify(sim.network);
  useEffect(() => setRows(toRows(sim.network)), [sim.name, netKey]);
  const set = (i: number, k: keyof Row, v: string) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const save = (next = rows) =>
    api(`/sims/${sim.name}/network`, "POST", { profile: toProfile(next) }).then(
      () => {
        setSaved(true);
        setTimeout(() => setSaved(false), 1500);
        onError(undefined);
        onChange();
      },
      (e: Error) => onError(e.message),
    );

  return (
    <div className="faults">
      <p className="lede">
        Make {sim.title} misbehave on purpose. A rule matches a method and a path prefix, then slows requests, refuses chosen calls, or refuses a share of them. Refusals use {sim.title}'s own error shape, and the same seed fails the same calls every run.
      </p>
      <MoreFaults sim={sim} onChange={onChange} onError={onError} />
      <h2 className="rules-title">Rules by endpoint</h2>
      <div className="presets">
        {Object.entries(PRESETS).map(([label, make]) => (
          <button key={label} className="ghost small" onClick={() => setRows((rs) => [...rs, make(sim.name)])}>
            {label}
          </button>
        ))}
      </div>
      {rows.length > 0 && (
        <div className="rules" role="table" aria-label="Fault rules">
          <div className="rule head" role="row">
            <span role="columnheader">Method</span>
            <span role="columnheader">Path starts with</span>
            <span role="columnheader">Delay ms</span>
            <span role="columnheader">Jitter ms</span>
            <span role="columnheader">Refuse with</span>
            <span role="columnheader">On calls</span>
            <span role="columnheader">Or % of calls</span>
            <span role="columnheader">Retry-After s</span>
            <span />
          </div>
          {rows.map((r, i) => (
            <div className="rule" role="row" key={i}>
              <select value={r.method} onChange={(e) => set(i, "method", e.target.value)} aria-label="Method">
                {["*", "GET", "POST", "PATCH", "PUT", "DELETE"].map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
              <input value={r.path} placeholder="any path" onChange={(e) => set(i, "path", e.target.value)} aria-label="Path prefix" />
              <input value={r.delay} inputMode="numeric" onChange={(e) => set(i, "delay", e.target.value)} aria-label="Delay in ms" />
              <input value={r.jitter} inputMode="numeric" onChange={(e) => set(i, "jitter", e.target.value)} aria-label="Jitter in ms" />
              <input value={r.status} inputMode="numeric" placeholder="status" onChange={(e) => set(i, "status", e.target.value)} aria-label="Status code" />
              <input value={r.onCalls} placeholder="1, 3" onChange={(e) => set(i, "onCalls", e.target.value)} aria-label="Call numbers" />
              <input value={r.rate} inputMode="decimal" onChange={(e) => set(i, "rate", e.target.value)} aria-label="Percent of calls" />
              <input value={r.retryAfter} inputMode="numeric" onChange={(e) => set(i, "retryAfter", e.target.value)} aria-label="Retry-After seconds" />
              <button className="ghost small" onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>
                Remove
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="actions">
        <button className="ghost" onClick={() => setRows((rs) => [...rs, { ...blank }])}>
          Add a rule
        </button>
        <button onClick={() => save()}>{saved ? "Saved" : "Save rules"}</button>
        {Object.keys(sim.network).length > 0 && (
          <button
            className="ghost"
            onClick={() => {
              setRows([]);
              save([]);
            }}
          >
            Turn all faults off
          </button>
        )}
      </div>
    </div>
  );
}

function MoreFaults({ sim, onChange, onError }: { sim: SimInfo; onChange: () => void; onError: (e?: string) => void }) {
  const f = sim.faults;
  const set = (next: SimInfo["faults"]) => api(`/sims/${sim.name}/faults`, "POST", next).then(onChange, (e: Error) => onError(e.message));
  return (
    <fieldset className="more-faults">
      <legend>Whole-service faults</legend>
      <label>
        <input type="checkbox" checked={!!f.revoke_credentials} onChange={(e) => set({ ...f, revoke_credentials: e.target.checked })} />
        Revoke credentials: every call fails as a revoked token
      </label>
      <label>
        <input type="checkbox" checked={f.rate_limits === "real"} onChange={(e) => set({ ...f, rate_limits: e.target.checked ? "real" : "off" })} />
        Enforce the real rate limit ({sim.rateLimit})
      </label>
      <label>
        <input type="checkbox" checked={!!f.duplicate_webhooks} onChange={(e) => set({ ...f, duplicate_webhooks: e.target.checked ? 0.5 : 0 })} />
        Deliver half of all webhooks twice
      </label>
      <label>
        <input type="checkbox" checked={!!f.page_cap} onChange={(e) => set({ ...f, page_cap: e.target.checked ? 2 : undefined })} />
        Cap every list page at 2 items
      </label>
    </fieldset>
  );
}

// ---------- snapshots ----------

type Diff = Record<string, { created: string[]; changed: string[]; deleted: string[] }>;

function Snapshots({ sim, onChange, onError }: { sim: SimInfo; onChange: () => void; onError: (e?: string) => void }) {
  const [label, setLabel] = useState("");
  const [diff, setDiff] = useState<{ id: string; body: Diff }>();
  const [draft, setDraft] = useState<string>();
  const fail = (e: Error) => onError(e.message);
  return (
    <div className="snaps">
      <p className="lede">Save the state before your agent runs. Afterwards, see what it created, changed and deleted, or roll back and run it again.</p>
      <form
        className="actions"
        onSubmit={(e) => {
          e.preventDefault();
          api(`/sims/${sim.name}/snapshot`, "POST", { label }).then(() => {
            setLabel("");
            onChange();
          }, fail);
        }}
      >
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Label, e.g. before the refund run" aria-label="Snapshot label" />
        <button type="submit">Save snapshot</button>
      </form>
      {sim.snapshots.length === 0 && <p className="empty">No snapshots yet.</p>}
      <ol className="snaplist">
        {[...sim.snapshots].reverse().map((s) => (
          <li key={s.id}>
            <div>
              <strong>{s.label || s.id}</strong>
              <span className="hint">
                {s.id}, simulated {s.at.replace("T", " ").slice(0, 16)}
              </span>
            </div>
            <div className="row-actions">
              <button className="ghost small" onClick={() => api<Diff>(`/sims/${sim.name}/diff?since=${s.id}`).then((body) => setDiff({ id: s.id, body }), fail)}>
                What changed
              </button>
              <button className="ghost small" onClick={() => api(`/sims/${sim.name}/draft?since=${s.id}`).then((b) => setDraft(JSON.stringify(b, null, 2)), fail)}>
                Draft checks
              </button>
              <button className="ghost small" onClick={() => api(`/sims/${sim.name}/restore`, "POST", { id: s.id }).then(onChange, fail)}>
                Restore
              </button>
            </div>
          </li>
        ))}
      </ol>
      {diff && (
        <div className="diff">
          <h2>Since {diff.id}</h2>
          {Object.keys(diff.body).length === 0 ? (
            <p className="empty">Nothing changed.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th scope="col">Table</th>
                  <th scope="col">Created</th>
                  <th scope="col">Changed</th>
                  <th scope="col">Deleted</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(diff.body).map(([t, d]) => (
                  <tr key={t}>
                    <th scope="row">{t.replace(/_/g, " ")}</th>
                    <td>{d.created.length || ""}</td>
                    <td>{d.changed.length || ""}</td>
                    <td className={d.deleted.length ? "del" : ""}>{d.deleted.length || ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      {draft && (
        <div className="diff">
          <h2 className="rules-title">Drafted checks</h2>
          <p className="hint">Save this as a .json file and grade later runs with understudy check, or paste it into Checks.</p>
          <pre tabIndex={0}>{draft}</pre>
        </div>
      )}
    </div>
  );
}

// ---------- checks ----------

function example(sim: SimInfo) {
  const first = Object.keys(sim.tables)[0] ?? "records";
  return JSON.stringify(
    {
      checks: [
        { id: `${sim.name}_${first}`, sim: sim.name, state: first, min: 1 },
        { id: `${sim.name}_no_deletes`, sim: sim.name, calls: { method: "DELETE" }, count: 0 },
      ],
    },
    null,
    2,
  );
}

interface Verdict {
  pass: boolean;
  results: { id: string; pass: boolean; actual: number; expected: string; error?: string }[];
}

function Checks({ sim, sims }: { sim: SimInfo; sims: SimInfo[] }) {
  const [text, setText] = useState(() => example(sim));
  const [result, setResult] = useState<Verdict>();
  const [err, setErr] = useState<string>();
  const run = () => {
    let spec: Json;
    try {
      spec = JSON.parse(text);
    } catch (e) {
      setErr(`That isn't valid JSON: ${(e as Error).message}`);
      return;
    }
    setErr(undefined);
    api<Verdict>("/check", "POST", spec).then(setResult, (e: Error) => setErr(e.message));
  };
  return (
    <div className="checks">
      <p className="lede">
        A check counts records, calls or events, narrowed with <code>where</code>, and compares the count with <code>count</code>, <code>min</code> or <code>max</code>. No model grades them, so the same run always gets the same result. Running now: {sims.map((s) => s.name).join(", ")}.
      </p>
      <textarea value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} rows={14} aria-label="Checks as JSON" />
      <div className="actions">
        <button onClick={run}>Run checks</button>
        <button className="ghost" onClick={() => setText(example(sim))}>
          Start from an example
        </button>
      </div>
      {err && (
        <p className="banner" role="alert">
          {err}
        </p>
      )}
      {result && (
        <div className={result.pass ? "verdict pass" : "verdict fail"} role="status">
          <p>{result.pass ? `All ${result.results.length} checks passed.` : `${result.results.filter((r) => !r.pass).length} of ${result.results.length} checks failed.`}</p>
          <ul>
            {result.results.map((r) => (
              <li key={r.id} className={r.pass ? "ok" : "bad"}>
                <strong>{r.pass ? "Pass" : "Fail"}</strong> {r.id}: got {r.actual}, expected {r.expected}
                {r.error && <span className="hint"> ({r.error})</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
