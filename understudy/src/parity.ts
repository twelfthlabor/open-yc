// `understudy parity`: how close the simulators' responses are to the real services, in checks.
//
// Two kinds of check, neither needing an account:
// - Spec: GitHub simulator responses are validated against GitHub's official OpenAPI description
//   (@octokit/openapi), operation by operation: every type, required field and enum is a check.
// - Live (--live): the same requests go to the real public endpoints of GitHub (octocat/Hello-World,
//   unauthenticated) and Kalshi (public market data), and each live response is compared with the
//   simulator's, field by field: a field missing from the simulator, a field the real API doesn't
//   return, or a different JSON type each fail a check.
// Only public data is read, and no credentials or user data are sent.
import { createRequire } from "node:module";
import type { Server } from "node:net";
import { type Json, Sim } from "./core/sim.ts";
import { startSim } from "./server.ts";
import { github } from "./sims/github.ts";
import { kalshi } from "./sims/kalshi.ts";

type Obj = Record<string, Json>;
export type Failure = { path: string; problem: string };
export type Result = { checks: number; failures: Failure[] };

// ---------- OpenAPI 3.0 schema checks ----------

const typeOf = (v: Json) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);

/** Validates a value against an OpenAPI 3.0 schema (already dereferenced), counting one check per assertion. */
export function validate(value: Json, schema: Obj, path = "$", out: Result = { checks: 0, failures: [] }, depth = 0): Result {
  if (!schema || depth > 12) return out;
  // `nullable` on the outer schema wins over whatever allOf/oneOf it wraps.
  if (value === null && schema.nullable) {
    out.checks++;
    return out;
  }
  if (schema.allOf) for (const s of schema.allOf) validate(value, s, path, out, depth + 1);
  const branches = schema.anyOf ?? schema.oneOf;
  if (branches) {
    out.checks++;
    const fits = branches.some((s: Obj) => validate(value, s, path, { checks: 0, failures: [] }, depth + 1).failures.length === 0);
    if (!fits) out.failures.push({ path, problem: `matches none of the ${branches.length} allowed shapes` });
    return out;
  }
  if (value === null) {
    if (schema.type || schema.properties) {
      out.checks++;
      if (!schema.nullable) out.failures.push({ path, problem: "is null, which the spec doesn't allow" });
    }
    return out;
  }
  if (schema.type) {
    out.checks++;
    const t = typeOf(value);
    if (!(schema.type === t || (schema.type === "number" && t === "integer"))) {
      out.failures.push({ path, problem: `is ${t}, the spec says ${schema.type}` });
      return out;
    }
  }
  if (schema.enum) {
    out.checks++;
    if (!schema.enum.includes(value)) out.failures.push({ path, problem: `is ${JSON.stringify(value)}, not one of ${JSON.stringify(schema.enum).slice(0, 120)}` });
  }
  if (typeOf(value) === "object") {
    for (const k of schema.required ?? []) {
      out.checks++;
      if (!(k in value)) out.failures.push({ path: `${path}.${k}`, problem: "is required by the spec but missing" });
    }
    for (const [k, s] of Object.entries(schema.properties ?? {})) if (k in value) validate(value[k], s as Obj, `${path}.${k}`, out, depth + 1);
  }
  if (Array.isArray(value) && schema.items) value.slice(0, 3).forEach((v, i) => validate(v, schema.items, `${path}[${i}]`, out, depth + 1));
  return out;
}

// ---------- live comparison ----------

/** Compares a simulated response with the live one, field by field. Null on either side matches any type. */
export function shapeDiff(live: Json, simulated: Json, path = "$", out: Result = { checks: 0, failures: [] }, depth = 0): Result {
  if (depth > 6) return out;
  const lt = typeOf(live);
  const st = typeOf(simulated);
  out.checks++;
  if (lt === "null" || st === "null") return out;
  const numeric = (t: string) => t === "integer" || t === "number";
  if (lt !== st && !(numeric(lt) && numeric(st))) {
    out.failures.push({ path, problem: `is ${st} in the simulator, ${lt} in the real API` });
    return out;
  }
  if (lt === "object") {
    for (const k of new Set([...Object.keys(live), ...Object.keys(simulated)])) {
      if (!(k in simulated)) {
        out.checks++;
        out.failures.push({ path: `${path}.${k}`, problem: "is returned by the real API but not by the simulator" });
      } else if (!(k in live)) {
        out.checks++;
        out.failures.push({ path: `${path}.${k}`, problem: "is returned by the simulator but not by the real API" });
      } else shapeDiff(live[k], simulated[k], `${path}.${k}`, out, depth + 1);
    }
  }
  if (lt === "array" && live.length && simulated.length) shapeDiff(live[0], simulated[0], `${path}[0]`, out, depth + 1);
  return out;
}

// ---------- probes ----------

type Probe = { vendor: string; name: string; sim: string; live?: string; spec?: [string, string] };

const GH = "acme/widgets";
const HELLO = "octocat/Hello-World";
const PROBES: Probe[] = [
  { vendor: "github", name: "get a repository", sim: `/repos/${GH}`, live: `/repos/${HELLO}`, spec: ["get", "/repos/{owner}/{repo}"] },
  { vendor: "github", name: "list issues", sim: `/repos/${GH}/issues?state=all&per_page=3`, live: `/repos/${HELLO}/issues?state=all&per_page=3`, spec: ["get", "/repos/{owner}/{repo}/issues"] },
  { vendor: "github", name: "get an issue", sim: `/repos/${GH}/issues/1`, live: `/repos/${HELLO}/issues/1`, spec: ["get", "/repos/{owner}/{repo}/issues/{issue_number}"] },
  { vendor: "github", name: "list pull requests", sim: `/repos/${GH}/pulls?state=all&per_page=3`, live: `/repos/${HELLO}/pulls?state=all&per_page=3`, spec: ["get", "/repos/{owner}/{repo}/pulls"] },
  { vendor: "github", name: "get a user", sim: "/users/mona", live: "/users/octocat", spec: ["get", "/users/{username}"] },
  { vendor: "github", name: "list labels", sim: `/repos/${GH}/labels`, live: `/repos/${HELLO}/labels`, spec: ["get", "/repos/{owner}/{repo}/labels"] },
  { vendor: "github", name: "list branches", sim: `/repos/${GH}/branches`, live: `/repos/${HELLO}/branches`, spec: ["get", "/repos/{owner}/{repo}/branches"] },
  { vendor: "github", name: "get a branch", sim: `/repos/${GH}/branches/main`, live: `/repos/${HELLO}/branches/master`, spec: ["get", "/repos/{owner}/{repo}/branches/{branch}"] },
  { vendor: "github", name: "list commits", sim: `/repos/${GH}/commits?sha=fix-login`, live: `/repos/${HELLO}/commits?per_page=2`, spec: ["get", "/repos/{owner}/{repo}/commits"] },
  { vendor: "github", name: "get a commit", sim: `/repos/${GH}/commits/fix-login`, live: `/repos/${HELLO}/commits/master`, spec: ["get", "/repos/{owner}/{repo}/commits/{ref}"] },
  { vendor: "github", name: "compare branches", sim: `/repos/${GH}/compare/main...fix-login`, live: `/repos/${HELLO}/compare/master...test`, spec: ["get", "/repos/{owner}/{repo}/compare/{basehead}"] },
  { vendor: "github", name: "get a file", sim: `/repos/${GH}/contents/README.md`, live: `/repos/${HELLO}/contents/README` },
  { vendor: "github", name: "get the readme", sim: `/repos/${GH}/readme`, live: `/repos/${HELLO}/readme`, spec: ["get", "/repos/{owner}/{repo}/readme"] },
  { vendor: "github", name: "get a tree", sim: `/repos/${GH}/git/trees/main?recursive=1`, live: `/repos/${HELLO}/git/trees/master?recursive=1`, spec: ["get", "/repos/{owner}/{repo}/git/trees/{tree_sha}"] },
  { vendor: "github", name: "get a ref", sim: `/repos/${GH}/git/ref/heads/main`, live: `/repos/${HELLO}/git/ref/heads/master`, spec: ["get", "/repos/{owner}/{repo}/git/ref/{ref}"] },
  { vendor: "github", name: "list a pull request's files", sim: `/repos/${GH}/pulls/4/files`, spec: ["get", "/repos/{owner}/{repo}/pulls/{pull_number}/files"] },
  { vendor: "github", name: "list a pull request's commits", sim: `/repos/${GH}/pulls/4/commits`, spec: ["get", "/repos/{owner}/{repo}/pulls/{pull_number}/commits"] },
  { vendor: "github", name: "list issue comments", sim: `/repos/${GH}/issues/1/comments`, live: `/repos/${HELLO}/issues/1/comments`, spec: ["get", "/repos/{owner}/{repo}/issues/{issue_number}/comments"] },
  { vendor: "kalshi", name: "exchange status", sim: "/trade-api/v2/exchange/status", live: "/trade-api/v2/exchange/status" },
  { vendor: "kalshi", name: "list open markets", sim: "/trade-api/v2/markets?limit=2&status=open", live: "/trade-api/v2/markets?limit=2&status=open&mve_filter=exclude" },
  { vendor: "kalshi", name: "get a market", sim: "/trade-api/v2/markets/KXHIGHNY-26JAN02-T45", live: "/trade-api/v2/markets/{ticker}" },
  { vendor: "kalshi", name: "market order book", sim: "/trade-api/v2/markets/KXHIGHNY-26JAN02-T45/orderbook", live: "/trade-api/v2/markets/{ticker}/orderbook" },
  { vendor: "kalshi", name: "list events", sim: "/trade-api/v2/events?limit=2", live: "/trade-api/v2/events?limit=2" },
  { vendor: "kalshi", name: "get an event", sim: "/trade-api/v2/events/KXHIGHNY-26JAN02", live: "/trade-api/v2/events/{event}" },
];

const LIVE_BASE: Record<string, string> = { github: "https://api.github.com", kalshi: "https://api.elections.kalshi.com" };

export type ProbeReport = { vendor: string; name: string; kind: "spec" | "live"; checks: number; passed: number; failures: Failure[]; error?: string };

function loadGithubSpec(): Obj | undefined {
  try {
    return createRequire(import.meta.url)("@octokit/openapi/generated/api.github.com.deref.json");
  } catch {
    return undefined;
  }
}

const toReport = (p: Probe, kind: "spec" | "live", r: Result): ProbeReport => ({ vendor: p.vendor, name: p.name, kind, checks: r.checks, passed: r.checks - r.failures.length, failures: r.failures });

export async function runParity(opts: { live?: boolean } = {}): Promise<{ probes: ProbeReport[]; notes: string[] }> {
  const notes: string[] = [];
  const sims = new Map<string, Sim>();
  const servers: Server[] = [];
  for (const [vendor, scenario] of [[github, "widgets"], [kalshi, "markets"]] as const) {
    const sim = new Sim(vendor);
    await sim.reset(scenario);
    sims.set(vendor.name, sim);
    servers.push(await startSim(sim, sims, 0));
  }
  const spec = loadGithubSpec();
  if (!spec) notes.push("GitHub spec checks skipped: install @octokit/openapi to run them.");
  const out: ProbeReport[] = [];
  const vars: Record<string, string> = {};
  try {
    for (const p of PROBES) {
      const simulated = await (await fetch(`${sims.get(p.vendor)!.baseUrl}${p.sim}`, { headers: { authorization: "token understudy", accept: "application/json" } })).json();
      if (p.spec && spec) {
        const schema = spec.paths?.[p.spec[1]]?.[p.spec[0]]?.responses?.["200"]?.content?.["application/json"]?.schema;
        if (schema) out.push(toReport(p, "spec", validate(simulated, schema)));
        else notes.push(`no 200 schema in the GitHub spec for ${p.spec.join(" ")}`);
      }
      if (!opts.live || !p.live) continue;
      const livePath = p.live.replace("{ticker}", vars.ticker ?? "").replace("{event}", vars.event ?? "");
      try {
        const res = await fetch(`${LIVE_BASE[p.vendor]}${livePath}`, { headers: { "user-agent": "understudy-parity", accept: "application/json" } });
        if (!res.ok) throw new Error(`HTTP ${res.status} from the real API`);
        const live = (await res.json()) as Obj;
        if (p.name === "list open markets" && live.markets?.[0]) {
          vars.ticker = live.markets[0].ticker;
          vars.event = live.markets[0].event_ticker;
        }
        out.push(toReport(p, "live", shapeDiff(live, simulated)));
      } catch (e) {
        out.push({ vendor: p.vendor, name: p.name, kind: "live", checks: 0, passed: 0, failures: [], error: (e as Error).message });
      }
    }
  } finally {
    await Promise.all(servers.map((s) => new Promise((ok) => s.close(ok))));
  }
  return { probes: out, notes };
}

/** Checks passed per vendor and kind. */
export function summarize(probes: ProbeReport[]) {
  const groups = new Map<string, { checks: number; passed: number }>();
  for (const p of probes) {
    const key = `${p.vendor} ${p.kind}`;
    const g = groups.get(key) ?? { checks: 0, passed: 0 };
    g.checks += p.checks;
    g.passed += p.passed;
    groups.set(key, g);
  }
  return [...groups].map(([key, g]) => ({ key, ...g, percent: g.checks ? Math.round((g.passed / g.checks) * 1000) / 10 : 0 }));
}
