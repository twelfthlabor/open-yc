// A local, stateful stand-in for Microsoft Word documents as agents reach them: through Microsoft
// Graph (v1.0) on OneDrive or SharePoint. Files, folders, uploads with conflict behavior and
// If-Match, downloads through pre-authenticated redirect URLs, PDF conversion (?format=pdf),
// search over names and document text, versions, copy with a monitor URL, sharing links, and
// paging with @odata.nextLink. Uploaded .docx files are opened and their paragraphs (with heading
// styles) are kept in state, so a test can check what an agent actually wrote.
import { createHash } from "node:crypto";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import type { Json, Req, Res, Sim, Vendor } from "../core/sim.ts";

type Obj = Record<string, Json>;
type Para = { style: string; text: string };

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const ME = { id: "48d31887-5fad-4d73-a9f5-3c356e68a038", displayName: "Ada Park", mail: "ada@harbor.example", userPrincipalName: "ada@harbor.example" };
const DRIVE_ID = "b!understudy-harbor-ada-onedrive";
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

// ---------- zip and docx ----------

/** Reads a zip archive's files. Throws on anything that isn't a zip. */
export function unzip(buf: Buffer): Map<string, Buffer> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip file");
  const files = new Map<string, Buffer>();
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = buf.readUInt16LE(eocd + 10); n > 0; n--) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad zip central directory");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    if (method !== 0 && method !== 8) throw new Error(`unsupported zip compression method ${method}`);
    files.set(name, method === 8 ? inflateRawSync(data) : Buffer.from(data));
  }
  return files;
}

/** Writes a zip archive with deflated entries and a fixed date, so output is deterministic. */
export function zip(files: [string, Buffer | string][]): Buffer {
  const parts: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const raw = Buffer.from(content);
    const data = deflateRawSync(raw);
    const nameBuf = Buffer.from(name);
    const crc = crc32(raw) >>> 0;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(8, 8);
    head.writeUInt16LE(0x5a21, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(raw.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    parts.push(head, nameBuf, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(8, 10);
    c.writeUInt16LE(0x5a21, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt32LE(offset, 42);
    centrals.push(c, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}

const unescapeXml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");
const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The paragraphs of a .docx (style and text), from word/document.xml. */
export function readDocx(buf: Buffer): Para[] {
  const xml = unzip(buf).get("word/document.xml");
  if (!xml) throw new Error("no word/document.xml, so not a Word document");
  const out: Para[] = [];
  for (const m of xml.toString("utf8").matchAll(/<w:p(?:\s[^>]*)?\/>|<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)) {
    const inner = m[1] ?? "";
    const style = /<w:pStyle\s+w:val="([^"]+)"/.exec(inner)?.[1] ?? "Normal";
    let text = "";
    for (const t of inner.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>/g)) text += t[0] === "<w:tab/>" ? "\t" : t[0] === "<w:br/>" ? "\n" : unescapeXml(t[1]);
    out.push({ style, text });
  }
  return out;
}

/** A minimal, valid .docx with the given paragraphs. */
export function writeDocx(paras: Para[]): Buffer {
  const p = paras.map((x) => `<w:p>${x.style !== "Normal" ? `<w:pPr><w:pStyle w:val="${x.style}"/></w:pPr>` : ""}<w:r><w:t xml:space="preserve">${escapeXml(x.text)}</w:t></w:r></w:p>`).join("");
  return zip([
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`],
    ["word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${p}</w:body></w:document>`],
  ]);
}

/** A plain PDF of the paragraphs (Helvetica, headings larger), as Graph's ?format=pdf returns. */
export function toPdf(paras: Para[]): Buffer {
  const lines: { size: number; text: string }[] = [];
  for (const p of paras) {
    const size = /^(Heading1|Title)$/.test(p.style) ? 18 : /^Heading/.test(p.style) ? 14 : 11;
    const width = Math.floor(1000 / size);
    let cur = "";
    for (const w of p.text.replace(/\t/g, "    ").split(/\s+/)) {
      if (cur && `${cur} ${w}`.length > width) {
        lines.push({ size, text: cur });
        cur = w;
      } else cur = `${cur} ${w}`.trim();
    }
    lines.push({ size, text: cur });
  }
  const pages: (typeof lines)[] = [];
  for (let i = 0; i < Math.max(lines.length, 1); i += 40) pages.push(lines.slice(i, i + 40));
  const pdfText = (s: string) => s.replace(/[\\()]/g, "\\$&").replace(/[^\x20-\x7e]/g, "?");
  const objects: string[] = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const kids: string[] = [];
  for (const pg of pages) {
    let y = 770;
    const stream = pg.map((l) => `BT /F1 ${l.size} Tf 56 ${(y -= l.size + 6)} Td (${pdfText(l.text)}) Tj ET`).join("\n");
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length} 0 R >>`);
    kids.push(`${objects.length} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

// ---------- items ----------

const items = (sim: Sim) => Object.values(sim.table("items"));
const childrenOf = (sim: Sim, id: string) => items(sim).filter((i) => i.parent === id).sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name));
const itemId = (sim: Sim) => `01UNDST${createHash("sha1").update(`${sim.seed}:item:${sim.next("graph:item")}`).digest("hex").toUpperCase().slice(0, 27)}`;
const fail = (status: number, code: string, message: string): Res => ({ status, body: { error: { code, message, innerError: { date: "2026-01-01T00:00:00", "request-id": "00000000-0000-4000-8000-0000understudy", "client-request-id": "00000000-0000-4000-8000-0000understudy" } } } });
const notFound = () => fail(404, "itemNotFound", "The resource could not be found.");
const baseUrl = (req: Req, sim: Sim) => `http://${String(req.headers.host ?? `127.0.0.1:${sim.port}`)}`;
const downloadUrl = (base: string, i: Obj, format?: string) => `${base}/_content/${i.id}/${i.version}${format ? `?format=${format}` : ""}`;
const mimeFor = (name: string) => (/\.docx$/i.test(name) ? DOCX : /\.pdf$/i.test(name) ? "application/pdf" : /\.(txt|md)$/i.test(name) ? "text/plain" : "application/octet-stream");
const invalidName = (name: Json) => typeof name !== "string" || !name || /["*:<>?/\\|]/.test(name) || /^\s|[\s.]$/.test(name) || name.length > 400;
const newFile = (sim: Sim, name: string, parent: string) => sim.put("items", { id: itemId(sim), name, parent, folder: false, version: 0, versions: [], created: sim.clock, modified: sim.clock });
const newFolder = (sim: Sim, name: string, parent: string) => sim.put("items", { id: itemId(sim), name, parent, folder: true, version: 1, versions: [], created: sim.clock, modified: sim.clock });

function pathOf(sim: Sim, item: Obj): string {
  const parts: string[] = [];
  for (let cur: Obj | undefined = item; cur && cur.id !== "root"; cur = sim.get("items", cur.parent)) parts.unshift(cur.name);
  return `/${parts.join("/")}`;
}

function byPath(sim: Sim, from: Obj, rel: string): Obj | undefined {
  let cur: Obj | undefined = from;
  for (const raw of rel.split("/").filter(Boolean)) {
    const name = decodeURIComponent(raw).toLowerCase();
    cur = cur && childrenOf(sim, cur.id).find((c) => c.name.toLowerCase() === name);
  }
  return cur;
}

function itemOut(sim: Sim, base: string, i: Obj, withDownload = false): Obj {
  const parent = i.parent ? sim.get("items", i.parent) : undefined;
  const user = { user: { id: ME.id, displayName: ME.displayName, email: ME.mail } };
  const common: Obj = {
    id: i.id,
    name: i.name,
    size: i.folder ? childrenOf(sim, i.id).reduce((s, c) => s + (c.size ?? 0), 0) : i.size,
    createdDateTime: iso(i.created),
    lastModifiedDateTime: iso(i.modified),
    webUrl: `https://harbor-my.sharepoint.com/personal/ada_harbor_example/Documents${i.id === "root" ? "" : encodeURI(pathOf(sim, i))}`,
    eTag: `"{${i.id}},${i.version}"`,
    cTag: `"c:{${i.id}},${i.version}"`,
    createdBy: user,
    lastModifiedBy: user,
    ...(parent ? { parentReference: { driveType: "business", driveId: DRIVE_ID, id: parent.id, path: parent.id === "root" ? "/drive/root:" : `/drive/root:${pathOf(sim, parent)}` } } : { root: {} }),
  };
  if (i.folder) return { ...common, folder: { childCount: childrenOf(sim, i.id).length } };
  return { ...common, file: { mimeType: i.mime }, ...(withDownload ? { "@microsoft.graph.downloadUrl": downloadUrl(base, i) } : {}) };
}

/** Stores file bytes and, for .docx, the document's paragraphs (or why they couldn't be read). */
function setContent(i: Obj, data: Buffer) {
  i.data = data.toString("base64");
  i.size = data.length;
  i.mime = mimeFor(i.name);
  i.paragraphs = undefined;
  i.docx_error = undefined;
  if (/\.docx$/i.test(i.name)) {
    try {
      i.paragraphs = readDocx(data);
    } catch (e) {
      i.docx_error = (e as Error).message;
    }
  }
  i.text = i.paragraphs ? i.paragraphs.map((p: Para) => p.text).join("\n") : i.mime === "text/plain" ? data.toString("utf8") : undefined;
}

function addVersion(sim: Sim, i: Obj, data: Buffer) {
  i.version += 1;
  setContent(i, data);
  i.versions.unshift({ id: `${i.version}.0`, size: data.length, modified: sim.clock, data: i.data });
  i.modified = sim.clock;
}

function freeName(sim: Sim, parent: string, name: string) {
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 1; ; n++) {
    const candidate = `${stem} ${n}${ext}`;
    if (!childrenOf(sim, parent).some((c) => c.name.toLowerCase() === candidate.toLowerCase())) return candidate;
  }
}

function event(sim: Sim, type: string, i: Obj) {
  sim.emit(type, { id: i.id, name: i.name, path: pathOf(sim, i), ...(i.paragraphs ? { paragraphs: i.paragraphs.length } : {}) }, []);
}

// ---------- routing ----------

type Target = { item?: Obj; parent?: Obj; leaf?: string; rest: string };

/** Resolves /me/drive/root, /me/drive/items/{id} and the path syntax root:/a/b.docx: plus a suffix. */
function resolve(sim: Sim, path: string): Target | Res {
  const m = /^\/(?:me|users\/[^/]+)\/drive(?:\/(root|items\/([^/:]+)))?(.*)$/.exec(path) ?? /^\/drives\/[^/]+(?:\/(root|items\/([^/:]+)))?(.*)$/.exec(path);
  if (!m) return fail(400, "invalidRequest", `Invalid request: ${path}`);
  if (!m[1]) return { rest: `drive${m[3]}` };
  const base = m[1] === "root" ? sim.get("items", "root") : sim.get("items", m[2]);
  if (!base) return notFound();
  let rest = m[3];
  if (!rest.startsWith(":")) return { item: base, rest };
  const close = rest.indexOf(":", 1);
  const rel = close < 0 ? rest.slice(1) : rest.slice(1, close);
  rest = close < 0 ? "" : rest.slice(close + 1);
  const parts = rel.split("/").filter(Boolean);
  const leaf = decodeURIComponent(parts.pop() ?? "");
  const parent = byPath(sim, base, parts.join("/"));
  return { item: parent && leaf ? childrenOf(sim, parent.id).find((c) => c.name.toLowerCase() === leaf.toLowerCase()) : parent, parent, leaf, rest };
}

function page(req: Req, base: string, rows: Obj[], out: (r: Obj) => Obj): Res {
  const top = Math.min(Number(req.query.get("$top") ?? 200) || 200, 1000);
  const skip = Number(req.query.get("$skiptoken") ?? 0) || 0;
  const slice = rows.slice(skip, skip + top);
  let nextLink: string | undefined;
  if (skip + top < rows.length) {
    const next = new URLSearchParams(req.query);
    next.set("$skiptoken", String(skip + top));
    next.set("$top", String(top));
    nextLink = `${base}${req.path}?${next}`;
  }
  return { status: 200, body: { value: slice.map(out), ...(nextLink ? { "@odata.nextLink": nextLink } : {}) } };
}

function upload(sim: Sim, req: Req, t: Target): Res {
  const data: Buffer = Buffer.isBuffer(req.body?.bytes) ? req.body.bytes : Buffer.alloc(0);
  const behavior = req.query.get("@microsoft.graph.conflictBehavior") ?? "replace";
  const ifMatch = req.headers["if-match"];
  let target: Obj | undefined = t.item;
  if (target?.folder) return fail(409, "nameAlreadyExists", "A folder with this name already exists.");
  if (target && ifMatch && ifMatch !== "*" && ![`"{${target.id}},${target.version}"`, `"c:{${target.id}},${target.version}"`].includes(String(ifMatch))) return fail(412, "preconditionFailed", "ETag does not match current item's value");
  if (!target) {
    if (!t.parent || !t.leaf) return notFound();
    if (invalidName(t.leaf)) return fail(400, "invalidRequest", `The provided name '${t.leaf}' contains invalid characters.`);
    target = newFile(sim, t.leaf, t.parent.id);
  } else if (behavior === "fail") return fail(409, "nameAlreadyExists", "The specified item name already exists.");
  else if (behavior === "rename") target = newFile(sim, freeName(sim, target.parent, target.name), target.parent);
  if (!target) return notFound();
  const file: Obj = target;
  addVersion(sim, file, data);
  const created = file.version === 1;
  event(sim, created ? "driveItem.created" : "driveItem.updated", file);
  return { status: created ? 201 : 200, body: itemOut(sim, baseUrl(req, sim), file) };
}

const PDF_FROM = /\.(docx|doc|rtf|odt|pptx|xlsx)$/i;

function download(sim: Sim, req: Req, id: string, version: string): Res {
  const i = sim.get("items", id);
  const v = i?.versions.find((x: Obj) => x.id === `${version}.0`);
  if (!i || !v) return notFound();
  const bytes = Buffer.from(v.data, "base64");
  if (req.query.get("format") !== "pdf") return { status: 200, body: bytes, headers: { "content-type": i.mime } };
  let paras: Para[] = [];
  try {
    paras = readDocx(bytes);
  } catch {
    // Conversion was refused earlier for files that aren't Word documents.
  }
  return { status: 200, body: toPdf(paras), headers: { "content-type": "application/pdf" } };
}

function itemRoutes(sim: Sim, req: Req, t: Target, url: string): Res {
  const { rest } = t;
  const m = req.method;
  if (rest === "/content" && m === "PUT") return upload(sim, req, t);
  const i = t.item;
  if (!i) return notFound();

  if (rest === "" || rest === "/") {
    if (m === "GET") return { status: 200, body: itemOut(sim, url, i, true) };
    if (m === "DELETE") {
      if (i.id === "root") return fail(403, "accessDenied", "The root of a drive can't be deleted.");
      const gone = [i];
      for (let k = 0; k < gone.length; k++) gone.push(...childrenOf(sim, gone[k].id));
      for (const x of gone) delete sim.table("items")[x.id];
      event(sim, "driveItem.deleted", i);
      return { status: 204, body: "" };
    }
    if (m === "PATCH") {
      const b = req.body ?? {};
      if (i.id === "root") return fail(400, "invalidRequest", "The root can't be renamed or moved.");
      const parent = sim.get("items", b.parentReference?.id ?? i.parent);
      if (!parent?.folder) return fail(400, "invalidRequest", "parentReference must be a folder.");
      for (let p: Obj | undefined = parent; p; p = sim.get("items", p.parent)) if (p.id === i.id) return fail(400, "invalidRequest", "An item can't be moved into itself.");
      const name = b.name ?? i.name;
      if (invalidName(name)) return fail(400, "invalidRequest", `The provided name '${name}' contains invalid characters.`);
      if (childrenOf(sim, parent.id).some((c) => c.id !== i.id && c.name.toLowerCase() === name.toLowerCase())) return fail(409, "nameAlreadyExists", "The specified item name already exists.");
      Object.assign(i, { name, parent: parent.id, modified: sim.clock });
      if (!i.folder) i.mime = mimeFor(name);
      event(sim, "driveItem.updated", i);
      return { status: 200, body: itemOut(sim, url, i) };
    }
  }

  if (rest === "/content" && m === "GET") {
    if (i.folder) return fail(400, "invalidRequest", "Folders have no content.");
    const format = req.query.get("format");
    if (format && format !== "pdf") return fail(400, "invalidRequest", `Unsupported format: ${format}`);
    // shortcut: only Office file types convert, and only .docx text comes through; others get 406.
    if (format === "pdf" && !PDF_FROM.test(i.name)) return fail(406, "notSupported", `Conversion from ${i.name.split(".").pop()} to pdf is not supported.`);
    if (format === "pdf" && i.docx_error) return fail(406, "notSupported", `This file couldn't be converted: ${i.docx_error}.`);
    return { status: 302, body: "", headers: { location: downloadUrl(url, i, format ?? undefined) } };
  }

  if (rest === "/children") {
    if (!i.folder) return fail(400, "invalidRequest", "The item is not a folder.");
    if (m === "GET") return page(req, url, childrenOf(sim, i.id), (c) => itemOut(sim, url, c));
    if (m === "POST") {
      const b = req.body ?? {};
      if (!b.folder) return fail(400, "invalidRequest", "Only folders can be created here; upload files with PUT .../content.");
      if (invalidName(b.name)) return fail(400, "invalidRequest", `The provided name '${b.name}' contains invalid characters.`);
      const behavior = b["@microsoft.graph.conflictBehavior"] ?? "fail";
      let name = b.name;
      const clash = childrenOf(sim, i.id).find((c) => c.name.toLowerCase() === name.toLowerCase());
      if (clash && behavior === "fail") return fail(409, "nameAlreadyExists", "The specified item name already exists.");
      if (clash && behavior === "replace") delete sim.table("items")[clash.id];
      if (clash && behavior === "rename") name = freeName(sim, i.id, name);
      const f = newFolder(sim, name, i.id);
      event(sim, "driveItem.created", f);
      return { status: 201, body: itemOut(sim, url, f) };
    }
  }

  const search = /^\/search\(q='((?:[^']|'')*)'\)$/.exec(decodeURIComponent(rest));
  if (search && m === "GET") {
    const words = search[1].replace(/''/g, "'").toLowerCase().split(/\s+/).filter(Boolean);
    const scope: Obj[] = [...childrenOf(sim, i.id)];
    for (let k = 0; k < scope.length; k++) scope.push(...childrenOf(sim, scope[k].id));
    // Graph searches names and file contents.
    const hits = scope.filter((x) => words.every((w) => `${x.name} ${x.text ?? ""}`.toLowerCase().includes(w)));
    return page(req, url, hits, (x) => ({ ...itemOut(sim, url, x), searchResult: {} }));
  }

  if (rest === "/versions" && m === "GET") return { status: 200, body: { value: (i.versions ?? []).map((v: Obj) => ({ id: v.id, lastModifiedDateTime: iso(v.modified), size: v.size, lastModifiedBy: { user: { displayName: ME.displayName } } })) } };
  const restore = /^\/versions\/([^/]+)\/restoreVersion$/.exec(rest);
  if (restore && m === "POST") {
    const v = (i.versions ?? []).find((x: Obj) => x.id === restore[1]);
    if (!v) return notFound();
    addVersion(sim, i, Buffer.from(v.data, "base64"));
    event(sim, "driveItem.updated", i);
    return { status: 204, body: "" };
  }

  if (rest === "/copy" && m === "POST") {
    const b = req.body ?? {};
    const parent = sim.get("items", b.parentReference?.id ?? i.parent);
    if (!parent?.folder) return fail(400, "invalidRequest", "parentReference must be a folder.");
    const name = b.name ?? i.name;
    if (childrenOf(sim, parent.id).some((c) => c.name.toLowerCase() === name.toLowerCase())) return fail(409, "nameAlreadyExists", "The specified item name already exists.");
    const copyTree = (src: Obj, into: string, as: string): Obj => {
      const kids = childrenOf(sim, src.id);
      const c = sim.put("items", { ...src, id: itemId(sim), name: as, parent: into, version: 1, versions: src.folder ? [] : [{ id: "1.0", size: src.size, modified: sim.clock, data: src.data }], created: sim.clock, modified: sim.clock });
      for (const ch of kids) copyTree(ch, c.id, ch.name);
      return c;
    };
    const copy = copyTree(i, parent.id, name);
    const op = sim.put("ops", { id: `op-${sim.next("graph:op")}`, resource: copy.id });
    event(sim, "driveItem.created", copy);
    // Graph copies asynchronously and hands back a monitor URL.
    return { status: 202, body: "", headers: { location: `${url}/_monitor/${op.id}` } };
  }

  if (rest === "/createLink" && m === "POST") {
    const b = req.body ?? {};
    if (!["view", "edit", "embed"].includes(b.type)) return fail(400, "invalidRequest", "type must be view, edit or embed.");
    const scope = b.scope ?? "anonymous";
    if (!["anonymous", "organization", "users"].includes(scope)) return fail(400, "invalidRequest", "scope must be anonymous, organization or users.");
    const id = `${i.id}:${b.type}:${scope}`;
    const existing = sim.get("links", id);
    const link = existing ?? sim.put("links", { id, item: i.id, type: b.type, scope, token: createHash("sha1").update(id).digest("base64url").slice(0, 22) });
    return { status: existing ? 200 : 201, body: { id: createHash("md5").update(id).digest("hex"), roles: [b.type === "edit" ? "write" : "read"], link: { type: link.type, scope: link.scope, webUrl: `https://harbor-my.sharepoint.com/:w:/g/personal/ada_harbor_example/${link.token}`, application: { id: "understudy", displayName: "understudy" } } } };
  }

  return fail(400, "invalidRequest", `Unsupported request: ${m} ${req.path}`);
}

function route(sim: Sim, req: Req): Res {
  const url = baseUrl(req, sim);
  // Pre-authenticated URLs, as Graph's downloadUrl and the /content redirect hand out.
  const dl = /^\/_content\/([^/]+)\/(\d+)$/.exec(req.path);
  if (dl) return download(sim, req, dl[1], dl[2]);
  const mon = /^\/_monitor\/([^/]+)$/.exec(req.path);
  if (mon) {
    const op = sim.get("ops", mon[1]);
    return op ? { status: 200, body: { operation: "itemCopy", status: "completed", percentageComplete: 100, resourceId: op.resource } } : notFound();
  }
  if (!/^Bearer \S+/.test(String(req.headers.authorization ?? ""))) return fail(401, "InvalidAuthenticationToken", "Access token is empty.");
  const path = req.path.replace(/^\/(v1\.0|beta)/, "");
  if (path === "/me") return { status: 200, body: { "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#users/$entity", ...ME, givenName: "Ada", surname: "Park", jobTitle: "Operations lead" } };
  const t = resolve(sim, path);
  if ("status" in t) return t;
  if (t.rest === "drive" || t.rest === "drive/") {
    const used = items(sim).reduce((s, i) => s + (i.size ?? 0), 0);
    const total = 1_099_511_627_776;
    return { status: 200, body: { id: DRIVE_ID, driveType: "business", name: "OneDrive", owner: { user: { id: ME.id, displayName: ME.displayName } }, quota: { total, used, remaining: total - used, deleted: 0, state: "normal" } } };
  }
  return itemRoutes(sim, req, t, url);
}

// ---------- scenario ----------

const root = (sim: Sim) => sim.put("items", { id: "root", name: "root", parent: null, folder: true, version: 1, versions: [], created: sim.clock, modified: sim.clock });

function seed(sim: Sim) {
  root(sim);
  const file = (name: string, parent: string, data: Buffer) => {
    sim.clock += 3_600_000;
    addVersion(sim, newFile(sim, name, parent), data);
  };
  const reports = newFolder(sim, "Reports", "root");
  const contracts = newFolder(sim, "Contracts", "root");
  const templates = newFolder(sim, "Templates", "root");
  file("Q4 Board Update.docx", reports.id, writeDocx([
    { style: "Heading1", text: "Q4 Board Update" },
    { style: "Normal", text: "Revenue grew 18% to $412,000. Wholesale accounts now make up 41% of sales." },
    { style: "Heading2", text: "Risks" },
    { style: "Normal", text: "The Northwind contract renews on 2026-02-01 and has a 60-day notice period." },
  ]));
  file("Northwind MSA.docx", contracts.id, writeDocx([
    { style: "Title", text: "Master Services Agreement" },
    { style: "Normal", text: "This agreement is between Harbor Coffee LLC and Northwind Cafe." },
    { style: "Heading2", text: "Term" },
    { style: "Normal", text: "The term is twelve months, renewing automatically unless either party gives 60 days' notice." },
  ]));
  file("Refund letter.docx", templates.id, writeDocx([
    { style: "Normal", text: "Dear {{customer}}," },
    { style: "Normal", text: "We have refunded {{amount}} to your original payment method." },
  ]));
  file("notes.txt", "root", Buffer.from("Call Ben about the January order.\n"));
}

export const word: Vendor = {
  name: "word",
  title: "Microsoft Word (Graph)",
  defaultPort: 4033,
  connect: (url) => `Client.initWithMiddleware({ baseUrl: "${url}", middleware }) with a middleware that sets Authorization (the SDK sends tokens only to https Graph hosts); under understudy exec, plain Client.init works`,
  parseBody(raw, type, bytes) {
    if (type.includes("json")) return raw ? JSON.parse(raw) : {};
    return { bytes };
  },
  handle(req, sim) {
    return route(sim, req);
  },
  pageParam: { name: "$top", default: 200 },
  rateLimit: { requests: 130, perMs: 10_000, status: 429, note: "a Graph-like budget of 130 requests per 10 seconds per app" },
  rejected(status) {
    if (status === 401) return fail(401, "InvalidAuthenticationToken", "Lifetime validation failed, the token is expired.");
    if (status === 429) return { ...fail(429, "activityLimitReached", "The request has been throttled."), headers: { "retry-after": "10" } };
    return fail(status, status === 503 ? "serviceNotAvailable" : "generalException", "An error occurred.");
  },
  scenarios: {
    empty: { description: "An empty OneDrive.", load: (sim) => void root(sim) },
    documents: {
      description: "Ada Park's OneDrive: Reports/Q4 Board Update.docx, Contracts/Northwind MSA.docx, Templates/Refund letter.docx (with {{customer}} and {{amount}} placeholders) and a notes.txt.",
      load: seed,
    },
  },
};
