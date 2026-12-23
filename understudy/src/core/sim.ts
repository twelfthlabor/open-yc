// The simulator engine shared by every vendor: deterministic clock, ids and randomness, state
// snapshots, the call log, the outbound event log, network faults and webhook delivery.
import { createHmac } from "node:crypto";

export type Json = any;
export type State = Record<string, Record<string, Json>>;

export interface Req {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | string[] | undefined>;
  body: Json;
}

export interface Res {
  status: number;
  body: Json;
  headers?: Record<string, string>;
}

export interface Vendor {
  name: string;
  title: string;
  defaultPort: number;
  /** How a client points at this simulator, shown in the dashboard and `run` output. */
  connect(baseUrl: string): string;
  /** `bytes` is the raw body, for vendors that take binary uploads (S3). */
  parseBody(raw: string, contentType: string, bytes: Buffer): Json;
  handle(req: Req, sim: Sim): Res | Promise<Res>;
  /** The vendor's own error for a request the network profile refused. */
  rejected(status: number, sim: Sim): Res;
  scenarios: Record<string, { description: string; load(sim: Sim): void | Promise<void> }>;
  /** Called after the clock moves, so time-based work (renewals) can run. */
  onAdvance?(sim: Sim, from: number, to: number): void | Promise<void>;
  /** For vendors that speak gRPC (Modal): HTTP/2 streams arriving on the simulator's port. */
  h2?(sim: Sim, stream: import("node:http2").ServerHttp2Stream, headers: import("node:http2").IncomingHttpHeaders): void;
  /** The page-size parameter and its default, for the page_cap fault. */
  pageParam: { name: string; default: number };
  /** The vendor's documented rate limit, enforced when faults.rate_limits is "real". */
  rateLimit: { requests: number; perMs: number; status: number; note: string };
}

/** Faults beyond the network profile. A reset turns them all off. */
export interface Faults {
  /** Every request fails as if the token had been revoked. */
  revoke_credentials?: boolean;
  /** Share of webhook deliveries (0 to 1) sent twice, as real providers sometimes do. */
  duplicate_webhooks?: number;
  /** Largest page any list returns, whatever the client asks for. */
  page_cap?: number;
  /** "real" enforces the vendor's documented rate limit. */
  rate_limits?: "real" | "off";
}

export interface Call {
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
  /** The headers replay needs: auth and idempotency key. Test credentials only reach a simulator. */
  headers?: Record<string, string>;
}

export interface OutEvent {
  seq: number;
  at: number;
  type: string;
  data: Json;
  deliveries: { url: string; status: number | "pending" | "error"; error?: string }[];
}

export interface Rule {
  delay_ms?: number;
  jitter_ms?: number;
  reject?: { rate?: number; on_calls?: number[]; status?: number; retry_after?: number; body?: Json };
}

/** Keys are "METHOD /path-prefix" (either part may be "*"); the longest matching key wins. */
export type NetworkProfile = Record<string, Rule>;

export const EPOCH = Date.UTC(2026, 0, 1, 0, 0, 0);
const CALL_CAP = 2000;
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Frozen {
  state: State;
  clock: number;
  counters: Record<string, number>;
  events: OutEvent[];
  eventSeq: number;
  extra: Json;
}

export interface Snapshot {
  id: string;
  label: string;
  at: number;
  frozen: Frozen;
}

export class Sim {
  state: State = {};
  clock = EPOCH;
  counters: Record<string, number> = {};
  calls: Call[] = [];
  events: OutEvent[] = [];
  snapshots: Snapshot[] = [];
  network: NetworkProfile = {};
  faults: Faults = {};
  scenario = "empty";
  private bucket: number[] = [];
  /** Vendor-specific memory that belongs with the state (idempotency keys). */
  extra: Json = {};
  /** URLs that receive every outbound event (webhooks), set with `--forward`. Survive resets. */
  forwards: string[] = [];
  port = 0;
  private callSeq = 0;
  private eventSeq = 0;
  private faultRng = mulberry32(1);
  private ruleCalls: Record<string, number> = {};
  private listeners = new Set<(kind: string, item: Json) => void>();
  private pending: Promise<void>[] = [];
  readonly vendor: Vendor;
  readonly seed: number;

  constructor(vendor: Vendor, seed = 42) {
    this.vendor = vendor;
    this.seed = seed;
  }

  get name() {
    return this.vendor.name;
  }

  get baseUrl() {
    return `http://127.0.0.1:${this.port}`;
  }

  now() {
    return this.clock;
  }

  nowSec() {
    return Math.floor(this.clock / 1000);
  }

  /** Next value of a named counter, starting at 1. */
  next(name: string) {
    this.counters[name] = (this.counters[name] ?? 0) + 1;
    return this.counters[name];
  }

  /** A deterministic id: the same calls after a reset produce the same ids. */
  id(prefix: string, length = 14, sep = "_") {
    const n = this.next(`id:${prefix}`);
    const rng = mulberry32(this.seed * 7919 + n * 104729 + hash(prefix));
    let s = "";
    for (let i = 0; i < length; i++) s += ALPHABET[Math.floor(rng() * ALPHABET.length)];
    return `${prefix}${sep}${s}`;
  }

  table(name: string): Record<string, Json> {
    return (this.state[name] ??= {});
  }

  put(name: string, record: Json) {
    this.table(name)[record.id] = record;
    return record;
  }

  get(name: string, id: string): Json | undefined {
    return this.state[name]?.[id];
  }

  find(id: string): Json | undefined {
    for (const t of Object.values(this.state)) if (t[id]) return t[id];
    return undefined;
  }

  on(fn: (kind: string, item: Json) => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  notify(kind: string, item: Json) {
    for (const fn of this.listeners) fn(kind, item);
  }

  /** Record an outbound event and POST it to each subscriber URL. */
  emit(type: string, data: Json, targets: { url: string; headers: (body: string) => Record<string, string> }[] = []) {
    const ev: OutEvent = { seq: ++this.eventSeq, at: this.clock, type, data, deliveries: [] };
    this.events.push(ev);
    const dup = this.faults.duplicate_webhooks ?? 0;
    const sends = targets.flatMap((t) => (dup > 0 && this.faultRng() < dup ? [t, t] : [t]));
    for (const t of sends) {
      const d: OutEvent["deliveries"][number] = { url: t.url, status: "pending" };
      ev.deliveries.push(d);
      const body = JSON.stringify(data);
      this.pending.push(
        fetch(t.url, { method: "POST", headers: { "content-type": "application/json", ...t.headers(body) }, body, signal: AbortSignal.timeout(10_000) })
          .then((r) => {
            d.status = r.status;
          })
          .catch((e: Error) => {
            d.status = "error";
            d.error = e.message;
          })
          .finally(() => this.notify("event", ev)),
      );
    }
    this.notify("event", ev);
    return ev;
  }

  /** Wait until every webhook delivery started so far has finished. */
  async settle() {
    while (this.pending.length) await Promise.all(this.pending.splice(0));
  }

  private freeze(): Frozen {
    return structuredClone({ state: this.state, clock: this.clock, counters: this.counters, events: this.events, eventSeq: this.eventSeq, extra: this.extra });
  }

  private thaw(f: Frozen) {
    const c = structuredClone(f);
    this.state = c.state;
    this.clock = c.clock;
    this.counters = c.counters;
    this.events = c.events;
    this.eventSeq = c.eventSeq;
    this.extra = c.extra;
  }

  snapshot(label = "") {
    const snap: Snapshot = { id: `snap_${this.snapshots.length + 1}`, label, at: this.clock, frozen: this.freeze() };
    this.snapshots.push(snap);
    return { id: snap.id, label, at: snap.at };
  }

  restore(id: string) {
    const snap = this.snapshots.find((s) => s.id === id);
    if (!snap) return false;
    this.thaw(snap.frozen);
    this.notify("reset", {});
    return true;
  }

  /** Created, changed and deleted records per table since a snapshot. */
  diff(id: string) {
    const snap = this.snapshots.find((s) => s.id === id);
    if (!snap) return undefined;
    return diffStates(snap.frozen.state, this.state);
  }

  async reset(scenario = this.scenario) {
    const sc = this.vendor.scenarios[scenario];
    if (!sc) throw new Error(`unknown scenario "${scenario}" for ${this.name}; try: ${Object.keys(this.vendor.scenarios).join(", ")}`);
    await this.settle();
    this.state = {};
    this.clock = EPOCH;
    this.counters = {};
    this.events = [];
    this.eventSeq = 0;
    this.extra = {};
    // A reset puts everything back to the scenario, faults included.
    this.network = {};
    this.faults = {};
    this.bucket = [];
    this.ruleCalls = {};
    this.faultRng = mulberry32(this.seed);
    this.scenario = scenario;
    await sc.load(this);
    // Scenario setup is history, not something the code under test did.
    this.calls = [];
    this.callSeq = 0;
    this.events = [];
    this.eventSeq = 0;
    this.notify("reset", {});
  }

  setFaults(f: Faults) {
    if (f.duplicate_webhooks !== undefined && !(f.duplicate_webhooks >= 0 && f.duplicate_webhooks <= 1)) throw new Error("duplicate_webhooks is a share between 0 and 1");
    if (f.page_cap !== undefined && f.page_cap !== null && !(Number.isInteger(f.page_cap) && f.page_cap >= 1)) throw new Error("page_cap must be a positive integer");
    if (f.rate_limits !== undefined && !["real", "off"].includes(f.rate_limits)) throw new Error('rate_limits is "real" or "off"');
    this.faults = { ...f };
    this.bucket = [];
  }

  setNetwork(profile: NetworkProfile) {
    this.network = profile;
    this.ruleCalls = {};
    this.faultRng = mulberry32(this.seed);
  }

  async advance(ms: number) {
    if (!(ms > 0)) throw new Error("advance needs a positive duration");
    const from = this.clock;
    this.clock += ms;
    await this.vendor.onAdvance?.(this, from, this.clock);
    this.notify("clock", { clock: this.clock });
  }

  /** Run a request through the network profile, then the vendor handler, and log it. */
  async request(req: Req, record = true): Promise<Res> {
    const started = performance.now();
    const rule = this.matchRule(req.method, req.path);
    let res: Res | undefined;
    let fault: string | undefined;
    if (rule) {
      const [key, r] = rule;
      const n = (this.ruleCalls[key] = (this.ruleCalls[key] ?? 0) + 1);
      const delay = Math.max(0, (r.delay_ms ?? 0) + (r.jitter_ms ? (this.faultRng() * 2 - 1) * r.jitter_ms : 0));
      if (delay) await new Promise((ok) => setTimeout(ok, delay));
      const rj = r.reject;
      if (rj && (rj.on_calls?.includes(n) || (rj.rate !== undefined && this.faultRng() < rj.rate))) {
        const status = rj.status ?? 503;
        res = rj.body !== undefined ? { status, body: rj.body } : this.vendor.rejected(status, this);
        if (rj.retry_after !== undefined) res.headers = { ...res.headers, "retry-after": String(rj.retry_after) };
        fault = `rejected by "${key}" (call ${n})`;
      } else if (delay) fault = `delayed ${Math.round(delay)} ms by "${key}"`;
    }
    if (!res && this.faults.revoke_credentials) {
      res = this.vendor.rejected(401, this);
      fault = "rejected: credentials revoked";
    }
    if (!res && this.faults.rate_limits === "real") {
      const { requests, perMs, status } = this.vendor.rateLimit;
      const now = Date.now();
      this.bucket = this.bucket.filter((t) => now - t < perMs);
      if (this.bucket.length >= requests) {
        res = this.vendor.rejected(status, this);
        const wait = Math.max(1, Math.ceil((perMs - (now - this.bucket[0])) / 1000));
        res.headers = { ...res.headers, "retry-after": String(wait) };
        fault = `rejected: over the real rate limit (${requests} per ${perMs / 1000} s)`;
      } else this.bucket.push(now);
    }
    if (!res && this.faults.page_cap) {
      // Lower the page size the client asked for (or the vendor default) to the cap.
      const { name, default: def } = this.vendor.pageParam;
      const cap = this.faults.page_cap;
      const asked = Number(req.query.get(name) ?? req.body?.[name] ?? def) || def;
      if (asked > cap) {
        if (req.body && typeof req.body === "object" && name in req.body) req.body = { ...req.body, [name]: String(cap) };
        else req.query.set(name, String(cap));
      }
    }
    res ??= await this.vendor.handle(req, this);
    if (record) {
      const call: Call = {
        seq: ++this.callSeq,
        at: this.clock,
        method: req.method,
        path: req.path,
        query: req.query.toString(),
        body: loggable(req.body),
        status: res.status,
        response: loggable(res.body),
        ms: Math.round(performance.now() - started),
        fault,
        headers: Object.fromEntries(["authorization", "idempotency-key", "content-type"].filter((h) => req.headers[h] !== undefined).map((h) => [h, String(req.headers[h])])),
      };
      this.calls.push(call);
      if (this.calls.length > CALL_CAP) this.calls.splice(0, this.calls.length - CALL_CAP);
      this.notify("call", call);
    }
    return res;
  }

  private matchRule(method: string, path: string): [string, Rule] | undefined {
    let best: [string, Rule] | undefined;
    for (const [key, rule] of Object.entries(this.network)) {
      const [m, p = "*"] = key.trim().split(/\s+/, 2);
      if (m !== "*" && m.toUpperCase() !== method) continue;
      if (p !== "*" && !path.startsWith(p)) continue;
      if (!best || key.length > best[0].length) best = [key, rule];
    }
    return best;
  }
}

/** Binary bodies are logged as their size, so the call log stays readable JSON. */
function loggable(v: Json): Json {
  if (Buffer.isBuffer(v)) return { binary: true, bytes: v.length };
  if (v && typeof v === "object" && Buffer.isBuffer(v.data)) return { ...v, data: { binary: true, bytes: v.data.length } };
  return v;
}

export function diffStates(before: State, after: State) {
  const out: Record<string, { created: string[]; changed: string[]; deleted: string[] }> = {};
  for (const t of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[t] ?? {};
    const b = after[t] ?? {};
    const d = { created: [] as string[], changed: [] as string[], deleted: [] as string[] };
    for (const id of Object.keys(b)) {
      if (!(id in a)) d.created.push(id);
      else if (JSON.stringify(a[id]) !== JSON.stringify(b[id])) d.changed.push(id);
    }
    for (const id of Object.keys(a)) if (!(id in b)) d.deleted.push(id);
    if (d.created.length || d.changed.length || d.deleted.length) out[t] = d;
  }
  return out;
}

/** Matches "/v1/customers/:id" against a path; returns the params, or undefined. A last ":path*" takes the rest. */
export function match(pattern: string, path: string): Record<string, string> | undefined {
  const p = pattern.split("/");
  const s = path.replace(/\/+$/, "").split("/");
  if (p.at(-1)!.endsWith("*") && s.length >= p.length) {
    p[p.length - 1] = p.at(-1)!.slice(0, -1);
    s.push(s.splice(p.length - 1).join("/"));
  }
  if (p.length !== s.length) return undefined;
  const out: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(":")) {
      if (!s[i]) return undefined;
      out[p[i].slice(1)] = decodeURIComponent(s[i]);
    } else if (p[i] !== s[i]) return undefined;
  }
  return out;
}

export type Route<C> = [method: string, pattern: string, fn: (c: C, params: Record<string, string>) => Res | Promise<Res>];

export function dispatch<C>(routes: Route<C>[], method: string, path: string, c: C): Promise<Res> | Res | undefined {
  for (const [m, pattern, fn] of routes) {
    if (m !== method) continue;
    const params = match(pattern, path);
    if (params) return fn(c, params);
  }
  return undefined;
}

export function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function hmacHex(secret: string, payload: string) {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

/** "90s", "15m", "48h", "30d", or plain milliseconds. */
export function parseDuration(v: string | number): number {
  if (typeof v === "number") return v;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(v.trim());
  if (!m) throw new Error(`can't read duration "${v}"; use e.g. 90s, 15m, 48h, 30d`);
  const unit = { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[(m[2] ?? "ms") as "ms"];
  return Number(m[1]) * unit;
}
