// HTTP: one listener per simulator (the vendor API plus its /_understudy control routes) and a
// hub that serves the dashboard, the combined control API and a live event stream.
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createH2Server, type ServerHttp2Stream } from "node:http2";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { extname, join, normalize } from "node:path";
import { gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";
import { draftChecks, runChecks, type Check } from "./core/checks.ts";
import { parseDuration, type Json, type Res, type Sim } from "./core/sim.ts";

const MAX_BODY = 5 * 1024 * 1024;
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export interface Options {
  host?: string;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        fail(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      // Some SDKs (PostHog's) compress their request bodies.
      const enc = String(req.headers["content-encoding"] ?? "");
      const opts = { maxOutputLength: MAX_BODY };
      try {
        const body = enc === "gzip" ? gunzipSync(raw, opts) : enc === "deflate" ? inflateSync(raw, opts) : enc === "zstd" ? zstdDecompressSync(raw, opts) : raw;
        ok(body);
      } catch (e) {
        fail(e);
      }
    });
    req.on("error", fail);
  });
}

function send(res: ServerResponse, r: Res) {
  if (Buffer.isBuffer(r.body)) {
    res.writeHead(r.status, { "content-type": "application/octet-stream", "content-length": String(r.body.length), ...r.headers });
    res.end(res.req.method === "HEAD" ? undefined : r.body);
    return;
  }
  const text = typeof r.body === "string";
  res.writeHead(r.status, { "content-type": text ? "text/plain; charset=utf-8" : "application/json; charset=utf-8", ...r.headers });
  res.end(text ? r.body : JSON.stringify(r.body));
}

const err = (status: number, message: string): Res => ({ status, body: { error: message } });

/** Refuse requests whose Host isn't loopback, so a web page can't reach us by DNS rebinding. */
function hostOk(req: IncomingMessage, opts: Options) {
  if (opts.host && opts.host !== "127.0.0.1" && opts.host !== "localhost") return true;
  return LOOPBACK.test(String(req.headers.host ?? ""));
}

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
        const req = { method: String(body.method ?? "POST").toUpperCase(), path: body.path, query: new URLSearchParams(body.query ?? {}), headers: { "x-understudy-actor": "dashboard", ...headers }, body: body.body ?? {} };
        // Reading, to draw the view, isn't logged and doesn't use up a fault's call count.
        return req.method === "GET" ? await sim.vendor.handle(req, sim) : await sim.request(req);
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

function listen(server: NetServer, port: number, host: string): Promise<number> {
  return new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(port, host, () => {
      server.off("error", fail);
      const a = server.address();
      ok(typeof a === "object" && a ? a.port : port);
    });
  });
}

/**
 * For a vendor with an h2 handler, one port serves both protocols: a connection that opens with
 * the HTTP/2 preface (gRPC clients) goes to an HTTP/2 server, anything else to the HTTP/1 server.
 */
function dualProtocol(http1: Server, sim: Sim, opts: Options): NetServer {
  const h2 = createH2Server();
  h2.on("stream", (stream: ServerHttp2Stream, headers) => {
    if (!(opts.host && opts.host !== "127.0.0.1" && opts.host !== "localhost") && !LOOPBACK.test(String(headers[":authority"] ?? ""))) {
      stream.respond({ ":status": 403 });
      stream.end("Host header is not loopback");
      return;
    }
    sim.vendor.h2!(sim, stream, headers);
  });
  const front = createNetServer((socket) => {
    socket.once("readable", () => {
      const head: Buffer | null = socket.read(4);
      if (!head) return socket.destroy();
      socket.unshift(head);
      (head.toString("latin1") === "PRI " ? h2 : http1).emit("connection", socket);
    });
  });
  // gRPC clients keep connections open, so closing the listener also ends them.
  const sockets = new Set<import("node:net").Socket>();
  front.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  const close = front.close.bind(front);
  front.close = (cb?: (err?: Error) => void) => {
    for (const s of sockets) s.destroy();
    h2.close();
    http1.close();
    return close(cb);
  };
  return front;
}

export async function startSim(sim: Sim, sims: Map<string, Sim>, port: number, opts: Options = {}): Promise<NetServer> {
  const server = createServer(async (req, res) => {
    try {
      if (!hostOk(req, opts)) return send(res, err(403, "Host header is not loopback"));
      const url = new URL(req.url ?? "/", "http://x");
      let bytes: Buffer;
      try {
        bytes = await readBody(req);
      } catch {
        return send(res, err(413, "request body over 5 MB"));
      }
      const raw = bytes.toString("utf8");
      if (url.pathname.startsWith("/_understudy")) {
        // JSON only, so a cross-site form post can't reach the control routes.
        if (req.method !== "GET" && !String(req.headers["content-type"] ?? "").includes("application/json")) return send(res, err(415, "control routes take JSON with content-type application/json"));
        let body: Json = {};
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch {
          return send(res, err(400, "control routes take JSON"));
        }
        return send(res, await control(sim, sims, req.method ?? "GET", url.pathname.slice("/_understudy".length), body, url.searchParams));
      }
      let body: Json;
      try {
        body = sim.vendor.parseBody(raw, String(req.headers["content-type"] ?? ""), bytes);
      } catch {
        return send(res, sim.vendor.rejected(400, sim));
      }
      send(res, await sim.request({ method: req.method ?? "GET", path: url.pathname, query: url.searchParams, headers: req.headers, body }));
    } catch (e) {
      send(res, err(500, `understudy internal error: ${(e as Error).message}`));
    }
  });
  const listener = sim.vendor.h2 ? dualProtocol(server, sim, opts) : server;
  sim.port = await listen(listener, port, opts.host ?? "127.0.0.1");
  return listener;
}

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };

export async function startHub(sims: Map<string, Sim>, port: number, dist: string, opts: Options = {}): Promise<{ server: Server; port: number }> {
  const streams = new Set<ServerResponse>();
  for (const sim of sims.values()) {
    sim.on((kind, item) => {
      const slim = kind === "call" ? { seq: item.seq, method: item.method, path: item.path, status: item.status, ms: item.ms, fault: item.fault } : kind === "event" ? { seq: item.seq, type: item.type } : item;
      const data = JSON.stringify({ sim: sim.name, kind, item: slim });
      for (const s of streams) s.write(`data: ${data}\n\n`);
    });
  }
  const server = createServer(async (req, res) => {
    try {
      if (!hostOk(req, opts)) return send(res, err(403, "Host header is not loopback"));
      const url = new URL(req.url ?? "/", "http://x");
      const p = url.pathname;
      if (p.startsWith("/api/")) {
        // Writes need a JSON content type, which a cross-site form can't send without a CORS preflight.
        if (req.method !== "GET" && !String(req.headers["content-type"] ?? "").includes("application/json")) return send(res, err(415, "send JSON with content-type application/json"));
        if (p === "/api/stream") {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
          res.write(": connected\n\n");
          streams.add(res);
          req.on("close", () => streams.delete(res));
          return;
        }
        let body: Json = {};
        const raw = (await readBody(req)).toString("utf8");
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch {
          return send(res, err(400, "invalid JSON"));
        }
        if (p === "/api/sims") return send(res, { status: 200, body: [...sims.values()].map(summary) });
        if (p === "/api/check" && req.method === "POST") return send(res, await check(sims, Array.isArray(body) ? body : body?.checks));
        if (p === "/api/reset" && req.method === "POST") {
          for (const s of sims.values()) await s.reset();
          return send(res, { status: 200, body: [...sims.values()].map(summary) });
        }
        const m = /^\/api\/sims\/([a-z]+)(\/.*)?$/.exec(p);
        const sim = m ? sims.get(m[1]) : undefined;
        if (!m || !sim) return send(res, err(404, "not found"));
        return send(res, await control(sim, sims, req.method ?? "GET", m[2] ?? "/", body, url.searchParams));
      }
      // The dashboard: built files from dist/, falling back to index.html.
      const rel = normalize(p === "/" ? "index.html" : decodeURIComponent(p.slice(1)));
      if (rel.startsWith("..")) return send(res, err(404, "not found"));
      for (const file of [rel, "index.html"]) {
        try {
          const data = await readFile(join(dist, file));
          res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
          return res.end(data);
        } catch {
          // try the next one
        }
      }
      return send(res, { status: 200, body: "The dashboard isn't built. Run `npm run build` in the understudy folder, or use the API under /api." });
    } catch (e) {
      send(res, err(500, (e as Error).message));
    }
  });
  const actual = await listen(server, port, opts.host ?? "127.0.0.1");
  return { server, port: actual };
}
