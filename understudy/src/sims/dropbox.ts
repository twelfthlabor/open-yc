// A local, stateful stand-in for the Dropbox API v2 (RPC and content endpoints), written from
// Dropbox's public reference. Paths are case-insensitive, files carry real content hashes, and
// errors use Dropbox's 409 `error_summary` shape. The SDK always builds https URLs, so pass it a
// fetch that rewrites the host: new Dropbox({ accessToken, fetch: (u, o) => fetch(u.replace(/^https:\/\/[^/]+/, base), o) }).
import { createHash } from "node:crypto";
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

type C = { req: Req; sim: Sim; a: Obj; bytes?: Buffer };
type Obj = Record<string, Json>;

const ok = (body: Json, headers?: Record<string, string>): Res => ({ status: 200, body, headers });
/** Dropbox route errors: 409 with a nested tagged union and a slash-joined summary. */
function routeError(tags: string[]): Res {
  let error: Obj = {};
  for (const t of [...tags].reverse()) error = Object.keys(error).length ? { ".tag": t, [t]: error } : { ".tag": t };
  return { status: 409, body: { error_summary: `${tags.join("/")}/..`, error } };
}
const notFound = () => routeError(["path", "not_found"]);
const badInput = (message: string): Res => ({ status: 400, body: `Error in call to API function: ${message}` });

const norm = (p: Json) => String(p ?? "").replace(/\/+$/, "").toLowerCase();
const parent = (lower: string) => lower.slice(0, lower.lastIndexOf("/"));
const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
const newId = (sim: Sim) => sim.id("id", 15, ":");
const rev = (sim: Sim) => createHash("sha1").update(`${sim.seed}:rev:${sim.next("rev")}`).digest("hex").slice(0, 15);

/** Dropbox's content_hash: SHA-256 over the concatenated SHA-256 of each 4 MiB block. */
export function contentHash(data: Buffer): string {
  const size = 4 * 1024 * 1024;
  const blocks: Buffer[] = [];
  for (let i = 0; i < data.length; i += size) blocks.push(createHash("sha256").update(data.subarray(i, i + size)).digest());
  return createHash("sha256").update(Buffer.concat(blocks)).digest("hex");
}

// ---------- store ----------

const all = (sim: Sim) => Object.values(sim.table("entries"));
const byPath = (sim: Sim, lower: string) => all(sim).find((e) => e.lower === lower);

/** Resolve "", "/path", "id:..." and "rev:..." as Dropbox does. */
function resolve(sim: Sim, p: Json): Obj | "root" | undefined {
  const s = String(p ?? "");
  if (s === "" || s === "/") return "root";
  if (s.startsWith("id:")) return sim.get("entries", s);
  if (s.startsWith("rev:")) return all(sim).find((e) => e.rev === s.slice(4));
  return byPath(sim, norm(s));
}

function metaOut(e: Obj): Obj {
  const common = { name: base(e.display), id: e.id, path_lower: e.lower, path_display: e.display };
  if (e.tag === "folder") return { ".tag": "folder", ...common };
  const data = Buffer.from(e.data, "base64");
  return { ".tag": "file", ...common, client_modified: iso(e.modified), server_modified: iso(e.modified), rev: e.rev, size: data.length, is_downloadable: true, content_hash: contentHash(data) };
}

function validPath(p: Json): string | undefined {
  const s = String(p ?? "");
  if (!s.startsWith("/") || s.endsWith("/") || s.includes("//")) return `path: '${s}' did not match pattern '(/(.|[\\r\\n])*)|(ns:[0-9]+(/.*)?)'`;
  return undefined;
}

/** Create missing ancestor folders, as Dropbox does on upload and create. False if a file is in the way. */
function ensureParents(sim: Sim, display: string) {
  let at = "";
  for (const part of display.split("/").slice(1, -1)) {
    at += `/${part}`;
    const existing = byPath(sim, at.toLowerCase());
    if (existing?.tag === "file") return false;
    if (!existing) sim.put("entries", { id: newId(sim), tag: "folder", lower: at.toLowerCase(), display: at, modified: sim.clock });
  }
  return true;
}

/** "a.txt" -> "a (1).txt", the autorename Dropbox applies. */
function freeName(sim: Sim, display: string): string {
  const name = base(display);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? display.slice(0, display.length - name.length + dot) : display;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 1; ; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!byPath(sim, candidate.toLowerCase())) return candidate;
  }
}

const children = (sim: Sim, lower: string, recursive: boolean) => all(sim).filter((e) => (recursive ? e.lower.startsWith(`${lower}/`) : parent(e.lower) === lower)).sort((a, b) => (a.lower < b.lower ? -1 : 1));
const event = (c: C, type: string, e: Obj) => c.sim.emit(`file.${type}`, { path: e.display, id: e.id, tag: e.tag }, []);

// ---------- routes ----------

function listPage(c: C, lower: string, recursive: boolean, start: number, limit: number): Res {
  const rows = children(c.sim, lower, recursive);
  const slice = rows.slice(start, start + limit);
  const cursor = Buffer.from(JSON.stringify({ lower, recursive, at: start + slice.length, limit })).toString("base64url");
  return ok({ entries: slice.map(metaOut), cursor, has_more: start + slice.length < rows.length });
}

function relocate(copy: boolean) {
  return (c: C): Res => {
    const src = resolve(c.sim, c.a.from_path);
    if (!src || src === "root") return routeError(["from_lookup", "not_found"]);
    const bad = validPath(c.a.to_path);
    if (bad) return badInput(bad);
    let to = String(c.a.to_path);
    if (to.toLowerCase().startsWith(`${src.lower}/`)) return routeError(["cant_move_folder_into_itself"]);
    const clash = byPath(c.sim, to.toLowerCase());
    if (clash && clash !== src) {
      if (!c.a.autorename) return routeError(["to", "conflict", clash.tag]);
      to = freeName(c.sim, to);
    }
    if (!ensureParents(c.sim, to)) return routeError(["to", "malformed_path"]);
    const moving = [src, ...(src.tag === "folder" ? children(c.sim, src.lower, true) : [])];
    const fromLen = src.display.length;
    let top: Obj = src;
    for (const e of moving) {
      const display = to + e.display.slice(fromLen);
      if (copy) {
        const dup = c.sim.put("entries", { ...e, id: newId(c.sim), lower: display.toLowerCase(), display, rev: e.tag === "file" ? rev(c.sim) : undefined, modified: c.sim.clock });
        if (e === src) top = dup;
      } else Object.assign(e, { lower: display.toLowerCase(), display });
    }
    event(c, copy ? "copied" : "moved", top);
    return ok({ metadata: metaOut(top) });
  };
}

const routes: Route<C>[] = [
  ["POST", "/2/users/get_current_account", () => ok({ account_id: "dbid:understudy", name: { given_name: "Understudy", surname: "Agent", familiar_name: "Understudy", display_name: "Understudy Agent", abbreviated_name: "UA" }, email: "agent@harbor.example", email_verified: true, disabled: false, locale: "en", referral_link: "", is_paired: false, account_type: { ".tag": "pro" }, root_info: { ".tag": "user", root_namespace_id: "1", home_namespace_id: "1" }, country: "US" })],
  [
    "POST",
    "/2/files/list_folder",
    (c) => {
      const target = resolve(c.sim, c.a.path);
      if (!target) return notFound();
      if (target !== "root" && target.tag === "file") return routeError(["path", "not_folder"]);
      return listPage(c, target === "root" ? "" : target.lower, !!c.a.recursive, 0, Math.min(Number(c.a.limit ?? 2000), 2000));
    },
  ],
  [
    "POST",
    "/2/files/list_folder/continue",
    (c) => {
      let cur: Obj;
      try {
        cur = JSON.parse(Buffer.from(String(c.a.cursor ?? ""), "base64url").toString());
      } catch {
        return routeError(["reset"]);
      }
      return listPage(c, cur.lower, cur.recursive, cur.at, cur.limit);
    },
  ],
  [
    "POST",
    "/2/files/get_metadata",
    (c) => {
      const e = resolve(c.sim, c.a.path);
      if (e === "root") return badInput("path: The root folder is unsupported.");
      return e ? ok(metaOut(e)) : notFound();
    },
  ],
  [
    "POST",
    "/2/files/create_folder_v2",
    (c) => {
      const bad = validPath(c.a.path);
      if (bad) return badInput(bad);
      let display = String(c.a.path);
      const clash = byPath(c.sim, display.toLowerCase());
      if (clash) {
        if (!c.a.autorename) return routeError(["path", "conflict", clash.tag]);
        display = freeName(c.sim, display);
      }
      if (!ensureParents(c.sim, display)) return routeError(["path", "conflict", "file"]);
      const e = c.sim.put("entries", { id: newId(c.sim), tag: "folder", lower: display.toLowerCase(), display, modified: c.sim.clock });
      event(c, "folder_created", e);
      return ok({ metadata: metaOut(e) });
    },
  ],
  [
    "POST",
    "/2/files/upload",
    (c) => {
      const bad = validPath(c.a.path);
      if (bad) return badInput(bad);
      const data = c.bytes ?? Buffer.alloc(0);
      const mode = typeof c.a.mode === "string" ? { ".tag": c.a.mode } : (c.a.mode ?? { ".tag": "add" });
      let display = String(c.a.path);
      const existing = byPath(c.sim, display.toLowerCase());
      if (existing?.tag === "folder") return routeError(["path", "conflict", "folder"]);
      if (existing && mode[".tag"] !== "overwrite") {
        // Identical bytes in add mode are a no-op in Dropbox, not a conflict.
        if (mode[".tag"] === "add" && Buffer.from(existing.data, "base64").equals(data)) return ok(metaOut(existing));
        const stale = mode[".tag"] === "add" || mode.update !== existing.rev;
        if (stale) {
          if (!c.a.autorename) return routeError(["path", "conflict", "file"]);
          display = freeName(c.sim, display);
        }
      }
      if (!ensureParents(c.sim, display)) return routeError(["path", "conflict", "file"]);
      const target = byPath(c.sim, display.toLowerCase());
      const fields = { data: data.toString("base64"), rev: rev(c.sim), modified: c.sim.clock };
      const e = target ? Object.assign(target, fields) : c.sim.put("entries", { id: newId(c.sim), tag: "file", lower: display.toLowerCase(), display, ...fields });
      event(c, "uploaded", e);
      return ok(metaOut(e));
    },
  ],
  [
    "POST",
    "/2/files/download",
    (c) => {
      const e = resolve(c.sim, c.a.path);
      if (!e || e === "root") return notFound();
      if (e.tag === "folder") return routeError(["path", "not_file"]);
      // Bytes in the body, metadata in a header (header-safe JSON), as Dropbox's content endpoints do.
      const result = JSON.stringify(metaOut(e)).replace(/[\u007f-￿]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
      return { status: 200, body: Buffer.from(e.data, "base64"), headers: { "content-type": "application/octet-stream", "dropbox-api-result": result } };
    },
  ],
  [
    "POST",
    "/2/files/delete_v2",
    (c) => {
      const e = resolve(c.sim, c.a.path);
      if (e === "root") return routeError(["path_lookup", "malformed_path"]);
      if (!e) return routeError(["path_lookup", "not_found"]);
      const out = metaOut(e);
      for (const x of [e, ...(e.tag === "folder" ? children(c.sim, e.lower, true) : [])]) delete c.sim.table("entries")[x.id];
      event(c, "deleted", e);
      return ok({ metadata: out });
    },
  ],
  ["POST", "/2/files/move_v2", relocate(false)],
  ["POST", "/2/files/copy_v2", relocate(true)],
  [
    "POST",
    "/2/files/search_v2",
    (c) => {
      const words = String(c.a.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      if (!words.length) return badInput("query: length must be at least 1");
      const scope = c.a.options?.path ? norm(c.a.options.path) : "";
      const max = Number(c.a.options?.max_results ?? 100);
      const exts: string[] = (c.a.options?.file_extensions ?? []).map((x: string) => `.${x.toLowerCase()}`);
      const hits = all(c.sim)
        .filter((e) => e.lower.startsWith(`${scope}/`) && words.every((w) => base(e.lower).includes(w)) && (!exts.length || exts.some((x) => e.lower.endsWith(x))))
        .sort((a, b) => (a.lower < b.lower ? -1 : 1));
      return ok({ matches: hits.slice(0, max).map((e) => ({ metadata: { ".tag": "metadata", metadata: metaOut(e) }, match_type: { ".tag": "filename" } })), has_more: hits.length > max });
    },
  ],
  [
    "POST",
    "/2/sharing/create_shared_link_with_settings",
    (c) => {
      const e = resolve(c.sim, c.a.path);
      if (!e || e === "root") return notFound();
      if (Object.values(c.sim.table("links")).some((l) => l.entry === e.id)) return routeError(["shared_link_already_exists"]);
      const l = c.sim.put("links", { id: `lnk_${c.sim.next("link")}`, entry: e.id, url: `https://www.dropbox.com/scl/fi/${createHash("sha1").update(e.id).digest("hex").slice(0, 21)}/${encodeURIComponent(base(e.display))}?dl=0` });
      event(c, "shared", e);
      return ok({ ".tag": e.tag, url: l.url, name: base(e.display), id: e.id, path_lower: e.lower, link_permissions: { can_revoke: true, resolved_visibility: { ".tag": "public" } } });
    },
  ],
];

// ---------- scenarios ----------

function seedFile(sim: Sim, display: string, text: string) {
  sim.clock += 600_000;
  ensureParents(sim, display);
  sim.put("entries", { id: newId(sim), tag: "file", lower: display.toLowerCase(), display, data: Buffer.from(text).toString("base64"), rev: rev(sim), modified: sim.clock });
}

export const dropbox: Vendor = {
  name: "dropbox",
  title: "Dropbox",
  defaultPort: 4025,
  connect: (url) => `new Dropbox({ accessToken: "sl.understudy", fetch: (u, o) => fetch(u.replace(/^https:\\/\\/[^/]+/, "${url}"), o) })`,
  parseBody(raw, type, bytes) {
    if (type.includes("octet-stream")) return { bytes };
    return raw ? JSON.parse(raw) : {};
  },
  async handle(req, sim) {
    if (!/^Bearer \S+/.test(String(req.headers.authorization ?? ""))) return { status: 401, body: { error_summary: "missing_token/..", error: { ".tag": "missing_token" } } };
    // Content endpoints carry their arguments in the Dropbox-API-Arg header.
    const header = req.headers["dropbox-api-arg"];
    let a: Obj = req.body?.bytes ? {} : (req.body ?? {});
    if (header) {
      try {
        a = JSON.parse(String(header));
      } catch {
        return badInput("Dropbox-API-Arg is not valid JSON");
      }
    }
    return (await dispatch(routes, req.method, req.path, { req, sim, a: a ?? {}, bytes: req.body?.bytes })) ?? { status: 404, body: "Unknown API function" };
  },
  pageParam: { name: "limit", default: 2000 },
  rateLimit: { requests: 1000, perMs: 60_000, status: 429, note: "a per-user budget of about 1000 calls a minute" },
  rejected(status) {
    if (status === 401) return { status, body: { error_summary: "expired_access_token/..", error: { ".tag": "expired_access_token" } } };
    if (status === 429) return { status, body: { error_summary: "too_many_requests/..", error: { reason: { ".tag": "too_many_requests" }, retry_after: 5 } }, headers: { "retry-after": "5" } };
    return { status, body: "Internal Server Error" };
  },
  scenarios: {
    empty: { description: "An empty Dropbox.", load() {} },
    studio: {
      description: "A design studio's Dropbox: /Clients/Northwind with a brief and two invoices, /Clients/Lumen with a brief, and /Templates with one file.",
      load(sim) {
        seedFile(sim, "/Clients/Northwind/Brief.md", "# Northwind rebrand\n\nDue 2026-02-01.");
        seedFile(sim, "/Clients/Northwind/Invoices/INV-1001.txt", "Invoice INV-1001: $4,200, paid.");
        seedFile(sim, "/Clients/Northwind/Invoices/INV-1002.txt", "Invoice INV-1002: $3,100, unpaid.");
        seedFile(sim, "/Clients/Lumen/Brief.md", "# Lumen site\n\nScoping.");
        seedFile(sim, "/Templates/Proposal.md", "# Proposal\n\nScope, timeline, price.");
      },
    },
  },
};
