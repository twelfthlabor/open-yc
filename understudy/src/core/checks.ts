// Checks: plain JSON assertions over simulator state, calls and outbound events, graded with no
// model. A test case is a list of checks; `understudy check case.json` exits non-zero on failure.
import type { Json, Sim } from "./sim.ts";

export interface Check {
  id: string;
  sim: string;
  /** Count records in a state table ("refunds", "messages", "issues"). */
  state?: string;
  /** Count logged calls; path is a prefix, path_regex a regular expression. */
  calls?: { method?: string; path?: string; path_regex?: string; status?: number };
  /** Count outbound events by type; a trailing * matches a prefix ("charge.*"). */
  events?: string;
  /** Dotted-path equality on each record, call (method, path, status, body.*) or event payload. */
  where?: Record<string, Json>;
  count?: number;
  min?: number;
  max?: number;
}

export interface CheckResult {
  id: string;
  pass: boolean;
  actual: number;
  expected: string;
  error?: string;
}

const get = (o: Json, path: string) => path.split(".").reduce((x: Json, k) => (x == null ? undefined : x[k]), o);

function matches(row: Json, where: Record<string, Json> = {}) {
  return Object.entries(where).every(([k, v]) => {
    const got = get(row, k);
    return typeof v === "object" && v !== null ? JSON.stringify(got) === JSON.stringify(v) : String(got) === String(v);
  });
}

export function runChecks(sims: Map<string, Sim>, checks: Check[]): CheckResult[] {
  return checks.map((c) => {
    const expected = c.count !== undefined ? `= ${c.count}` : [c.min !== undefined && `>= ${c.min}`, c.max !== undefined && `<= ${c.max}`].filter(Boolean).join(" and ") || ">= 1";
    const fail = (error: string): CheckResult => ({ id: c.id, pass: false, actual: 0, expected, error });
    const sim = sims.get(c.sim);
    if (!sim) return fail(`no simulator named "${c.sim}"`);
    let rows: Json[];
    if (c.state) rows = Object.values(sim.state[c.state] ?? {});
    else if (c.calls) {
      const { method, path, path_regex, status } = c.calls;
      let re: RegExp | undefined;
      try {
        re = path_regex ? new RegExp(path_regex) : undefined;
      } catch (e) {
        return fail(`bad path_regex: ${(e as Error).message}`);
      }
      rows = sim.calls.filter((x) => (!method || x.method === method.toUpperCase()) && (!path || x.path.startsWith(path)) && (!re || re.test(x.path)) && (status === undefined || x.status === status));
    } else if (c.events) {
      const t = c.events;
      rows = sim.events.filter((e) => (t.endsWith("*") ? e.type.startsWith(t.slice(0, -1)) : e.type === t)).map((e) => e.data);
    } else return fail('a check needs one of "state", "calls" or "events"');
    const actual = rows.filter((r) => matches(r, c.where)).length;
    let pass: boolean;
    if (c.count !== undefined) pass = actual === c.count;
    else if (c.min === undefined && c.max === undefined) pass = actual >= 1;
    else pass = (c.min === undefined || actual >= c.min) && (c.max === undefined || actual <= c.max);
    return { id: c.id, pass, actual, expected };
  });
}

/** Draft checks that pin down what changed since a snapshot: table sizes and event counts. */
export function draftChecks(sim: Sim, snapshotId: string): Check[] | undefined {
  const diff = sim.diff(snapshotId);
  const snap = sim.snapshots.find((s) => s.id === snapshotId);
  if (!diff || !snap) return undefined;
  const checks: Check[] = Object.keys(diff).map((table) => ({ id: `${sim.name}_${table}_count`, sim: sim.name, state: table, count: Object.keys(sim.state[table] ?? {}).length }));
  const types = new Set(sim.events.filter((e) => e.seq > snap.frozen.eventSeq).map((e) => e.type));
  for (const type of types) checks.push({ id: `${sim.name}_${type.replace(/\W+/g, "_")}`, sim: sim.name, events: type, count: sim.events.filter((e) => e.type === type).length });
  checks.push({ id: `${sim.name}_no_server_errors`, sim: sim.name, calls: { status: 500 }, count: 0 });
  return checks;
}
