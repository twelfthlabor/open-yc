// HTTP: one listener per simulator (the vendor API plus its /_understudy control routes) and a
// hub that serves the dashboard, the combined control API and a live event stream.
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createH2Server, type ServerHttp2Stream } from "node:http2";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { extname, join, normalize } from "node:path";
import { gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";
import { control, err, hubApi } from "./core/control.ts";
import type { Json, Res, Sim } from "./core/sim.ts";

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

/** Refuse requests whose Host isn't loopback, so a web page can't reach us by DNS rebinding. */
function hostOk(req: IncomingMessage, opts: Options) {
  if (opts.host && opts.host !== "127.0.0.1" && opts.host !== "localhost") return true;
  return LOOPBACK.test(String(req.headers.host ?? ""));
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
        return send(res, await hubApi(sims, req.method ?? "GET", p.slice("/api".length), body, url.searchParams));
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
