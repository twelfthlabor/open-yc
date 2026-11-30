// A local, stateful stand-in for the Google Drive API (v3), written from Google's public reference,
// including a parser for the `q` search language, `fields` masks and multipart uploads.
// Point the official client at it with drive({ version: "v3", auth, rootUrl: "<base>/" }).
import { createHash } from "node:crypto";
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

type C = { req: Req; sim: Sim; b: Json; q: URLSearchParams; bytes: Buffer };
type Obj = Record<string, Json>;

const FOLDER = "application/vnd.google-apps.folder";
const DEFAULT_FILE_FIELDS = "kind,id,name,mimeType";

function gerr(code: number, message: string, reason: string, extra: Obj = {}): Res {
  return { status: code, body: { error: { code, message, errors: [{ message, domain: "global", reason, ...extra }] } } };
}
const notFound = (id: string) => gerr(404, `File not found: ${id}.`, "notFound", { location: "fileId", locationType: "parameter" });
const invalid = (message: string, location = "q") => gerr(400, message, "invalid", { location, locationType: "parameter" });
const tooManyParents = () => gerr(403, "Increasing the number of parents is not allowed", "cannotAddParent");

const fileId = (sim: Sim) => createHash("sha1").update(`${sim.seed}:drive:${sim.next("file")}`).digest("base64url").slice(0, 33);
const iso = (sim: Sim) => new Date(sim.clock).toISOString();
const me = (sim: Sim) => Object.values(sim.table("account"))[0];
const md5 = (b: Buffer) => createHash("md5").update(b).digest("hex");

// ---------- the q language ----------

type Tok = { t: "str" | "word" | "op" | "(" | ")"; v: string };
type Pred = (f: Obj) => boolean;

function lex(q: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < q.length) {
    const ch = q[i];
    if (/\s/.test(ch)) i++;
    else if (ch === "'") {
      let s = "";
      i++;
      while (i < q.length && q[i] !== "'") {
        if (q[i] === "\\" && i + 1 < q.length) i++;
        s += q[i++];
      }
      if (i >= q.length) throw new Error("unterminated string");
      i++;
      out.push({ t: "str", v: s });
    } else if (ch === "(" || ch === ")") {
      out.push({ t: ch, v: ch });
      i++;
    } else {
      const m = /^(!=|<=|>=|=|<|>)/.exec(q.slice(i)) ?? /^[A-Za-z_][\w.]*/.exec(q.slice(i));
      if (!m) throw new Error(`unexpected "${ch}"`);
      out.push({ t: /^[=<>!]/.test(m[0]) ? "op" : "word", v: m[0] });
      i += m[0].length;
    }
  }
  return out;
}

function compare(op: string, a: Json, b: Json) {
  if (op === "=") return a === b;
  if (op === "!=") return a !== b;
  if (op === "<") return a < b;
  if (op === "<=") return a <= b;
  if (op === ">") return a > b;
  return a >= b;
}

function compileQuery(q: string, sim: Sim): Pred {
  const toks = lex(q);
  let p = 0;
  const word = (v: string) => toks[p]?.t === "word" && toks[p].v.toLowerCase() === v;
  const binary = (next: () => Pred, kw: string, join: (a: boolean, b: boolean) => boolean) => (): Pred => {
    let left = next();
    while (word(kw)) {
      p++;
      const right = next();
      const l = left;
      left = (f) => join(l(f), right(f));
    }
    return left;
  };
  const term = (): Pred => {
    if (toks[p]?.t === "(") {
      p++;
      const inner = or();
      if (toks[p++]?.t !== ")") throw new Error("missing )");
      return inner;
    }
    // 'value' in parents | owners | writers | readers
    if (toks[p]?.t === "str" && toks[p + 1]?.v === "in") {
      const value = toks[p].v;
      const coll = toks[p + 2]?.v;
      p += 3;
      if (coll === "parents") return (f) => f.parents.includes(value);
      if (coll === "owners") return (f) => f.owner === value;
      if (coll === "writers" || coll === "readers") return (f) => f.owner === value || Object.values(sim.table("permissions")).some((x) => x.fileId === f.id && x.emailAddress === value && (coll === "readers" || x.role !== "reader"));
      throw new Error(`unknown collection ${coll}`);
    }
    const field = toks[p++]?.v;
    if (word("contains")) {
      p++;
      const value = String(toks[p++]?.v ?? "").toLowerCase();
      if (field === "name") return (f) => f.name.toLowerCase().includes(value);
      if (field === "mimeType") return (f) => f.mimeType.includes(value);
      if (field === "fullText") return (f) => `${f.name} ${f.description ?? ""} ${Buffer.from(f.content, "base64").toString()}`.toLowerCase().includes(value);
      throw new Error(`contains isn't supported for ${field}`);
    }
    const op = toks[p++];
    const value = toks[p++];
    if (op?.t !== "op" || !value) throw new Error(`expected an operator after ${field}`);
    if (field === "trashed" || field === "starred") return (f) => compare(op.v, Boolean(f[field]), value.v === "true");
    if (field === "name" || field === "mimeType") return (f) => compare(op.v, f[field], value.v);
    if (field === "modifiedTime" || field === "createdTime") return (f) => compare(op.v, f[field], new Date(value.v).toISOString());
    throw new Error(`unknown field ${field}`);
  };
  const not = (): Pred => {
    if (!word("not")) return term();
    p++;
    const inner = not();
    return (f) => !inner(f);
  };
  const and = binary(not, "and", (a, b) => a && b);
  const or = binary(and, "or", (a, b) => a || b);
  const pred = or();
  if (p < toks.length) throw new Error(`unexpected "${toks[p].v}"`);
  return pred;
}

// ---------- fields masks ----------

/** Apply a `fields` mask like "nextPageToken, files(id, name, parents)". */
function pick(obj: Json, mask: string | null): Json {
  if (!mask || mask.trim() === "*") return obj;
  const parse = (s: string): Record<string, string | null> => {
    const out: Record<string, string | null> = {};
    let depth = 0;
    let cur = "";
    const flush = () => {
      const t = cur.trim();
      cur = "";
      if (!t) return;
      const m = /^([\w/]+)\((.*)\)$/s.exec(t);
      out[m ? m[1] : t] = m ? m[2] : null;
    };
    for (const ch of s) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (ch === "," && depth === 0) flush();
      else cur += ch;
    }
    flush();
    return out;
  };
  const apply = (o: Json, spec: Record<string, string | null>): Json => {
    if (Array.isArray(o)) return o.map((x) => apply(x, spec));
    if (!o || typeof o !== "object") return o;
    const out: Obj = {};
    for (const [k, sub] of Object.entries(spec)) if (o[k] !== undefined) out[k] = sub ? apply(o[k], parse(sub)) : o[k];
    return out;
  };
  return apply(obj, parse(mask));
}

function fileOut(sim: Sim, f: Obj): Obj {
  const owner = me(sim);
  const folder = f.mimeType === FOLDER;
  return {
    kind: "drive#file",
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    description: f.description,
    parents: f.parents,
    starred: f.starred,
    trashed: f.trashed,
    createdTime: f.createdTime,
    modifiedTime: f.modifiedTime,
    size: folder ? undefined : String(f.size),
    md5Checksum: folder ? undefined : f.md5,
    webViewLink: `https://drive.google.com/file/d/${f.id}/view`,
    owners: [{ kind: "drive#user", displayName: owner.name, emailAddress: f.owner, me: f.owner === owner.emailAddress }],
    capabilities: { canEdit: true, canDelete: true, canShare: true },
  };
}

const respond = (c: C, f: Obj): Res => ({ status: 200, body: pick(fileOut(c.sim, f), c.q.get("fields") ?? DEFAULT_FILE_FIELDS) });

// ---------- uploads ----------

/** Split a multipart/related body into its JSON metadata and its media. */
function parseMultipart(bytes: Buffer, contentType: string): { meta: Obj; media?: Buffer; mediaType?: string } | undefined {
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1];
  if (!boundary) return undefined;
  const sep = Buffer.from(`--${boundary}`);
  const out: { meta: Obj; media?: Buffer; mediaType?: string } = { meta: {} };
  let at = bytes.indexOf(sep);
  while (at >= 0) {
    const next = bytes.indexOf(sep, at + sep.length);
    if (next < 0) break;
    const part = bytes.subarray(at + sep.length, next);
    at = next;
    const split = part.indexOf("\r\n\r\n");
    if (split < 0) continue;
    const head = part.subarray(0, split).toString();
    let body = part.subarray(split + 4);
    if (body.subarray(-2).toString() === "\r\n") body = body.subarray(0, -2);
    const type = /content-type:\s*([^\r\n;]+)/i.exec(head)?.[1]?.trim() ?? "";
    if (type === "application/json" && !Object.keys(out.meta).length) out.meta = JSON.parse(body.toString() || "{}");
    else {
      out.media = /content-transfer-encoding:\s*base64/i.test(head) ? Buffer.from(body.toString(), "base64") : body;
      out.mediaType = type;
    }
  }
  return out;
}

/** The first parent id that isn't a live folder, if any. */
function badParent(sim: Sim, parents: string[]): string | undefined {
  return parents.find((id) => {
    const p = sim.get("files", id);
    return !p || p.trashed || p.mimeType !== FOLDER;
  });
}

function createFile(c: C, meta: Obj, media?: Buffer, mediaType?: string): Res {
  if (meta.name !== undefined && typeof meta.name !== "string") return invalid("Invalid value for name", "name");
  const parents: string[] = (meta.parents ?? ["root"]).map((p: string) => (p === "root" ? me(c.sim).rootId : p));
  if (parents.length > 1) return tooManyParents();
  const bad = badParent(c.sim, parents);
  if (bad) return notFound(bad);
  const data = media ?? Buffer.alloc(0);
  const f = c.sim.put("files", {
    id: fileId(c.sim),
    name: meta.name ?? "Untitled",
    mimeType: meta.mimeType ?? mediaType ?? "application/octet-stream",
    description: meta.description,
    parents,
    starred: meta.starred === true,
    trashed: false,
    content: data.toString("base64"),
    size: data.length,
    md5: md5(data),
    owner: me(c.sim).emailAddress,
    createdTime: iso(c.sim),
    modifiedTime: iso(c.sim),
  });
  c.sim.emit("file.created", { id: f.id, name: f.name, mimeType: f.mimeType, parents: f.parents });
  return respond(c, f);
}

function updateFile(c: C, f: Obj, meta: Obj, media?: Buffer): Res {
  const add = (c.q.get("addParents") ?? "").split(",").filter(Boolean);
  const remove = (c.q.get("removeParents") ?? "").split(",").filter(Boolean);
  if (add.includes(f.id)) return gerr(403, "A file cannot be its own parent.", "cannotAddParent");
  const bad = badParent(c.sim, add);
  if (bad) return notFound(bad);
  const parents = [...new Set([...f.parents.filter((x: string) => !remove.includes(x)), ...add])];
  if (parents.length > 1) return tooManyParents();
  f.parents = parents;
  if (meta.name !== undefined) f.name = String(meta.name);
  for (const k of ["description", "starred", "trashed", "mimeType"]) if (meta[k] !== undefined) f[k] = meta[k];
  if (media) {
    f.content = media.toString("base64");
    f.size = media.length;
    f.md5 = md5(media);
  }
  f.modifiedTime = iso(c.sim);
  c.sim.emit(meta.trashed === true ? "file.trashed" : "file.updated", { id: f.id, name: f.name, parents: f.parents });
  return respond(c, f);
}

function withFile(fn: (c: C, f: Obj) => Res) {
  return (c: C, p: Record<string, string>) => {
    const f = c.sim.get("files", p.id === "root" ? me(c.sim).rootId : p.id);
    return f ? fn(c, f) : notFound(p.id);
  };
}

const routes: Route<C>[] = [
  [
    "GET",
    "/drive/v3/about",
    (c) => {
      const a = me(c.sim);
      const usage = Object.values(c.sim.table("files")).reduce((s, f) => s + f.size, 0);
      return { status: 200, body: pick({ kind: "drive#about", user: { kind: "drive#user", displayName: a.name, emailAddress: a.emailAddress, me: true }, storageQuota: { limit: "16106127360", usage: String(usage) } }, c.q.get("fields")) };
    },
  ],
  [
    "GET",
    "/drive/v3/files",
    (c) => {
      const q = c.q.get("q");
      let pred: Pred = () => true;
      if (q) {
        try {
          pred = compileQuery(q.replace(/'root' in parents/g, `'${me(c.sim).rootId}' in parents`), c.sim);
        } catch (e) {
          return invalid(`Invalid Value: ${(e as Error).message}`);
        }
      }
      // Trashed files only show up when the query asks about trash.
      let rows = Object.values(c.sim.table("files")).filter((f) => f.id !== me(c.sim).rootId && (q?.includes("trashed") || !f.trashed) && pred(f));
      const [key, dir] = (c.q.get("orderBy") ?? "").split(",")[0].trim().split(/\s+/);
      const field = key === "folder" ? "mimeType" : key;
      if (field) rows = rows.sort((a, b) => (a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : 0) * (dir === "desc" ? -1 : 1));
      const size = Math.min(Number(c.q.get("pageSize") ?? 100) || 100, 1000);
      const start = Number(c.q.get("pageToken") ?? 0) || 0;
      const next = start + size < rows.length ? String(start + size) : undefined;
      const body = { kind: "drive#fileList", incompleteSearch: false, nextPageToken: next, files: rows.slice(start, start + size).map((f) => fileOut(c.sim, f)) };
      return { status: 200, body: pick(body, c.q.get("fields") ?? `kind,incompleteSearch,nextPageToken,files(${DEFAULT_FILE_FIELDS})`) };
    },
  ],
  ["POST", "/drive/v3/files", (c) => createFile(c, c.b ?? {})],
  [
    "POST",
    "/upload/drive/v3/files",
    (c) => {
      const type = String(c.req.headers["content-type"] ?? "");
      const kind = c.q.get("uploadType") ?? "media";
      if (kind === "media") return createFile(c, {}, c.bytes, type);
      if (kind !== "multipart") return invalid(`Unsupported uploadType: ${kind}`, "uploadType");
      const parts = parseMultipart(c.bytes, type);
      return parts ? createFile(c, parts.meta, parts.media, parts.mediaType) : invalid("Malformed multipart body.", "uploadType");
    },
  ],
  [
    "GET",
    "/drive/v3/files/:id",
    withFile((c, f) => {
      if (c.q.get("alt") !== "media") return respond(c, f);
      if (f.mimeType.startsWith("application/vnd.google-apps")) return gerr(403, "Only files with binary content can be downloaded. Use Export with Docs Editors files.", "fileNotDownloadable", { location: "alt", locationType: "parameter" });
      return { status: 200, body: Buffer.from(f.content, "base64"), headers: { "content-type": f.mimeType } };
    }),
  ],
  ["PATCH", "/drive/v3/files/:id", withFile((c, f) => updateFile(c, f, c.b ?? {}))],
  [
    "PATCH",
    "/upload/drive/v3/files/:id",
    withFile((c, f) => {
      if (c.q.get("uploadType") !== "multipart") return updateFile(c, f, {}, c.bytes);
      const parts = parseMultipart(c.bytes, String(c.req.headers["content-type"] ?? ""));
      return parts ? updateFile(c, f, parts.meta, parts.media) : invalid("Malformed multipart body.", "uploadType");
    }),
  ],
  ["POST", "/drive/v3/files/:id/copy", withFile((c, f) => createFile(c, { name: c.b?.name ?? `Copy of ${f.name}`, parents: c.b?.parents ?? f.parents, mimeType: f.mimeType, description: f.description }, Buffer.from(f.content, "base64")))],
  [
    "DELETE",
    "/drive/v3/files/:id",
    withFile((c, f) => {
      // Deleting a folder deletes everything under it.
      const gone = new Set<string>([f.id]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const x of Object.values(c.sim.table("files"))) {
          if (!gone.has(x.id) && x.parents.some((p: string) => gone.has(p))) {
            gone.add(x.id);
            grew = true;
          }
        }
      }
      for (const id of gone) delete c.sim.table("files")[id];
      c.sim.emit("file.deleted", { id: f.id, name: f.name, count: gone.size });
      return { status: 204, body: "" };
    }),
  ],
  [
    "POST",
    "/drive/v3/files/:id/permissions",
    withFile((c, f) => {
      const { role, type, emailAddress, domain } = c.b ?? {};
      if (!["reader", "commenter", "writer", "organizer", "owner"].includes(role)) return invalid("The permission role field is required.", "permission.role");
      if (!["user", "group", "domain", "anyone"].includes(type)) return invalid("The permission type field is required.", "permission.type");
      if ((type === "user" || type === "group") && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAddress ?? "")) return invalid("The permission emailAddress field is required.", "permission.emailAddress");
      const perm = c.sim.put("permissions", { id: String(c.sim.next("perm") + 10_000), fileId: f.id, role, type, emailAddress, domain });
      c.sim.emit("permission.created", { fileId: f.id, role, type, emailAddress, notify: c.q.get("sendNotificationEmail") !== "false" });
      return { status: 200, body: { kind: "drive#permission", id: perm.id, type, role, emailAddress } };
    }),
  ],
  [
    "GET",
    "/drive/v3/files/:id/permissions",
    withFile((c, f) => {
      const owner = { kind: "drive#permission", id: "owner", type: "user", role: "owner", emailAddress: f.owner };
      const rest = Object.values(c.sim.table("permissions"))
        .filter((x) => x.fileId === f.id)
        .map((x) => ({ kind: "drive#permission", id: x.id, type: x.type, role: x.role, emailAddress: x.emailAddress }));
      return { status: 200, body: { kind: "drive#permissionList", permissions: [owner, ...rest] } };
    }),
  ],
];

// ---------- scenarios ----------

function account(sim: Sim, name: string, email: string) {
  const rootId = "0AUnderstudyRootFolderUk9PVA";
  sim.put("account", { id: "me", name, emailAddress: email, rootId });
  sim.put("files", { id: rootId, name: "My Drive", mimeType: FOLDER, parents: [], starred: false, trashed: false, content: "", size: 0, md5: "", owner: email, createdTime: iso(sim), modifiedTime: iso(sim) });
  return rootId;
}

function seedFile(sim: Sim, name: string, mimeType: string, parent: string, body = "", extra: Obj = {}) {
  sim.clock += 600_000;
  const data = Buffer.from(body);
  return sim.put("files", { id: fileId(sim), name, mimeType, parents: [parent], starred: false, trashed: false, content: data.toString("base64"), size: data.length, md5: md5(data), owner: me(sim).emailAddress, createdTime: iso(sim), modifiedTime: iso(sim), ...extra }).id;
}

export const drive: Vendor = {
  name: "drive",
  title: "Google Drive",
  defaultPort: 4022,
  connect: (url) => `drive({ version: "v3", auth: oauthClient, rootUrl: "${url}/" })`,
  // Uploads are binary; metadata requests are JSON. `data` keeps the raw bytes for uploads.
  parseBody(raw, type, bytes) {
    return { data: bytes, json: type.includes("application/json") && raw ? JSON.parse(raw) : undefined };
  },
  async handle(req, sim) {
    if (!/^Bearer\s+\S+/.test(String(req.headers.authorization ?? ""))) return gerr(401, "Request is missing required authentication credential. Expected OAuth 2 access token, login cookie or other valid authentication credential.", "required");
    return (await dispatch(routes, req.method, req.path, { req, sim, b: req.body?.json, q: req.query, bytes: req.body?.data ?? Buffer.alloc(0) })) ?? gerr(404, "Not Found", "notFound");
  },
  pageParam: { name: "pageSize", default: 100 },
  rateLimit: { requests: 1000, perMs: 100_000, status: 403, note: "Drive's default, 1,000 requests per 100 seconds per user" },
  rejected(status) {
    if (status === 401) return gerr(401, "Invalid Credentials", "authError");
    if (status === 403 || status === 429) return gerr(status, "User rate limit exceeded.", "userRateLimitExceeded");
    return gerr(status, "Backend Error", "backendError");
  },
  scenarios: {
    empty: {
      description: "An empty My Drive for agent@harbor.example.",
      load(sim) {
        account(sim, "Understudy Agent", "agent@harbor.example");
      },
    },
    team: {
      description: "agent@harbor.example's Drive: a Reports folder with two CSV exports, a Contracts folder with a shared PDF, a starred roadmap note, and a file in the trash.",
      load(sim) {
        const root = account(sim, "Understudy Agent", "agent@harbor.example");
        const reports = seedFile(sim, "Reports", FOLDER, root);
        const contracts = seedFile(sim, "Contracts", FOLDER, root);
        seedFile(sim, "export-2025-12.csv", "text/csv", reports, "id,customer,amount\n1,Northwind,4800\n");
        seedFile(sim, "export-2026-01.csv", "text/csv", reports, "id,customer,amount\n3,Copperleaf,1250\n");
        const msa = seedFile(sim, "Northwind MSA.pdf", "application/pdf", contracts, "%PDF-1.7 Northwind master services agreement");
        sim.put("permissions", { id: "10001", fileId: msa, role: "reader", type: "user", emailAddress: "legal@northwind.example" });
        seedFile(sim, "Roadmap notes.txt", "text/plain", root, "Q1: streaming export, SSO fixes, dark mode.", { starred: true });
        seedFile(sim, "old-logo.png", "image/png", root, "png", { trashed: true });
      },
    },
  },
};
