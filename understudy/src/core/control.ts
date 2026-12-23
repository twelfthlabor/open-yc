// The control API: state, clock, faults, snapshots, checks and replay. It needs nothing from Node,
// so the HTTP server and the hosted page, which runs the simulators in the browser, share it.
import { draftChecks, runChecks, type Check } from "./checks.ts";
import { parseDuration, type Json, type Res, type Sim } from "./sim.ts";

export const err = (status: number, message: string): Res => ({ status, body: { error: message } });

export function summary(sim: Sim) {
  return {
    name: sim.name,
    title: sim.vendor.title,
    port: sim.port,
    baseUrl: sim.baseUrl,
    connect: sim.vendor.connect(sim.baseUrl),
    scenario: sim.scenario,
    scenarios: Object.fromEntries(Object.entries(sim.vendor.scenarios).map(([k, v]) => [k, v.description])),
    clock: new Date(sim.clock).toISOString(),
    calls: sim.calls.length,
    events: sim.events.length,
    tables: Object.fromEntries(Object.entries(sim.state).map(([k, v]) => [k, Object.keys(v).length])),
    network: sim.network,
    faults: sim.faults,
    rateLimit: sim.vendor.rateLimit.note,
    snapshots: sim.snapshots.map((s) => ({ id: s.id, label: s.label, at: new Date(s.at).toISOString() })),
    forwards: sim.forwards,
  };
}

async function check(sims: Map<string, Sim>, checks: Check[]): Promise<Res> {
  if (!Array.isArray(checks) || !checks.length) return err(400, 'send {"checks": [...]}');
  await Promise.all([...sims.values()].map((s) => s.settle()));
  const results = runChecks(sims, checks);
  return { status: 200, body: { pass: results.every((r) => r.pass), results } };
}

/** The control plane for one simulator. `sub` is the path after /_understudy. */
export async function control(sim: Sim, sims: Map<string, Sim>, method: string, sub: string, body: Json, query: URLSearchParams): Promise<Res> {
  const key = `${method} ${sub.replace(/\/+$/, "") || "/"}`;
  try {
    switch (key) {
      case "GET /":
        return { status: 200, body: summary(sim) };
      case "POST /act": {
        // A person acting in a vendor view (posting in Slack, refunding in Stripe): the request goes
        // through the simulator like any API call, so it is logged and faults apply.
        if (typeof body?.path !== "string" || !body.path.startsWith("/") || body.path.startsWith("/_understudy")) return err(400, "act needs a vendor API path");
        const headers = Object.fromEntries(Object.entries(body.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
        let parsed = body.body ?? {};
        if (typeof body.raw === "string") {
          // Bytes as a client would send them: the vendor parses them, as it does on its own port.
          try {
            parsed = sim.vendor.parseBody(body.raw, headers["content-type"] ?? "", Buffer.from(body.raw));
          } catch {
            return sim.vendor.rejected(400, sim);
          }
        }
        const req = { method: String(body.method ?? "POST").toUpperCase(), path: body.path, query: new URLSearchParams(body.query ?? {}), headers: { "x-understudy-actor": "dashboard", ...headers }, body: parsed };
        // Reading, to draw a view, isn't logged and doesn't use up a fault's call count.
        return req.method === "GET" && body.raw === undefined ? await sim.vendor.handle(req, sim) : await sim.request(req);
      }
      case "GET /state": {
        const table = query.get("table");
        return { status: 200, body: table ? (sim.state[table] ?? {}) : sim.state };
      }
      case "GET /calls": {
        const since = Number(query.get("since") ?? 0);
        const limit = Math.min(Number(query.get("limit") ?? 200), 2000);
        return { status: 200, body: sim.calls.filter((c) => c.seq > since).slice(-limit) };
      }
      case "GET /events":
        return { status: 200, body: sim.events.filter((e) => e.seq > Number(query.get("since") ?? 0)) };
      case "POST /reset":
        await sim.reset(body?.scenario ?? sim.scenario);
        return { status: 200, body: summary(sim) };
      case "POST /scenario":
        if (!body?.name) return err(400, 'send {"name": "<scenario>"}');
        await sim.reset(body.name);
        return { status: 200, body: summary(sim) };
      case "POST /seed": {
        if (!body || typeof body !== "object" || Array.isArray(body)) return err(400, 'send {"<table>": [records]}');
        for (const [table, rows] of Object.entries(body)) {
          if (!Array.isArray(rows) || rows.some((r) => !r || typeof r !== "object")) return err(400, `"${table}" must be an array of record objects`);
        }
        let n = 0;
        for (const [table, rows] of Object.entries(body) as [string, Json[]][]) {
          for (const r of rows) {
            sim.put(table, { ...r, id: r.id ?? sim.id(table.replace(/s$/, "").slice(0, 6)) });
            n++;
          }
        }
        sim.notify("reset", {});
        return { status: 200, body: { seeded: n } };
      }
      case "GET /snapshots":
        return { status: 200, body: summary(sim).snapshots };
      case "POST /snapshot":
        return { status: 200, body: sim.snapshot(String(body?.label ?? "")) };
      case "POST /restore":
        return sim.restore(String(body?.id)) ? { status: 200, body: summary(sim) } : err(404, `no snapshot "${body?.id}"`);
      case "GET /diff": {
        const d = sim.diff(String(query.get("since")));
        return d ? { status: 200, body: d } : err(404, `no snapshot "${query.get("since")}"; take one with POST /_understudy/snapshot`);
      }
      case "GET /draft": {
        const d = draftChecks(sim, String(query.get("since")));
        return d ? { status: 200, body: { checks: d } } : err(404, `no snapshot "${query.get("since")}"`);
      }
      case "GET /network":
        return { status: 200, body: sim.network };
      case "POST /network": {
        const profile = body?.profile ?? body;
        if (!profile || typeof profile !== "object" || Array.isArray(profile)) return err(400, 'send {"profile": {"POST /v1/refunds": {"reject": {"on_calls": [1], "status": 429}}}}');
        sim.setNetwork(profile);
        sim.notify("reset", {});
        return { status: 200, body: sim.network };
      }
      case "GET /faults":
        return { status: 200, body: { faults: sim.faults, rate_limit: sim.vendor.rateLimit.note } };
      case "POST /faults":
        if (!body || typeof body !== "object" || Array.isArray(body)) return err(400, 'send {"revoke_credentials"?, "duplicate_webhooks"?, "page_cap"?, "rate_limits"?}');
        sim.setFaults(body);
        sim.notify("reset", {});
        return { status: 200, body: { faults: sim.faults } };
      case "GET /clock":
        return { status: 200, body: { now: new Date(sim.clock).toISOString(), ms: sim.clock } };
      case "POST /clock":
        await sim.advance(parseDuration(body?.advance ?? ""));
        return { status: 200, body: { now: new Date(sim.clock).toISOString(), ms: sim.clock } };
      case "POST /replay": {
        // Reset to the scenario, resend every recorded call, and report each response that differs.
        // Resets are deterministic, so a faithful replay matches byte for byte, ids included.
        const calls: Json[] = Array.isArray(body?.calls) ? body.calls : [];
        if (!calls.length) return err(400, 'send {"calls": [...]} as returned by GET /_understudy/calls');
        await sim.reset(body.scenario ?? sim.scenario);
        const diffs: Json[] = [];
        let skipped = 0;
        for (const c of calls) {
          // Refused calls never reached the handler; slowed ones did and must be replayed.
          if (String(c.fault ?? "").startsWith("rejected")) {
            skipped++;
            continue;
          }
          const res = await sim.request({ method: c.method, path: c.path, query: new URLSearchParams(c.query ?? ""), headers: c.headers ?? {}, body: c.body ?? {} });
          const same = res.status === c.status && JSON.stringify(res.body) === JSON.stringify(c.response);
          if (!same) diffs.push({ seq: c.seq, method: c.method, path: c.path, recorded: { status: c.status, body: c.response }, replayed: { status: res.status, body: res.body } });
        }
        return { status: 200, body: { replayed: calls.length - skipped, skipped_faulted: skipped, matched: calls.length - skipped - diffs.length, diffs } };
      }
      case "POST /settle":
        await sim.settle();
        return { status: 200, body: { settled: true } };
      case "POST /check":
        return check(sims, (Array.isArray(body) ? body : (body?.checks ?? [])).map((c: Check) => ({ ...c, sim: c.sim ?? sim.name })));
      default:
        return err(404, `unknown control route ${key}`);
    }
  } catch (e) {
    return err(400, (e as Error).message);
  }
}

/** The dashboard's API over every simulator. `path` is the part after /api. */
export async function hubApi(sims: Map<string, Sim>, method: string, path: string, body: Json, query: URLSearchParams): Promise<Res> {
  if (path === "/sims") return { status: 200, body: [...sims.values()].map(summary) };
  if (path === "/check" && method === "POST") return check(sims, Array.isArray(body) ? body : body?.checks);
  if (path === "/reset" && method === "POST") {
    for (const s of sims.values()) await s.reset();
    return { status: 200, body: [...sims.values()].map(summary) };
  }
  const m = /^\/sims\/([a-z0-9]+)(\/.*)?$/.exec(path);
  const sim = m ? sims.get(m[1]) : undefined;
  if (!m || !sim) return err(404, "not found");
  return control(sim, sims, method, m[2] ?? "/", body, query);
}
