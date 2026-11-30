// A local, stateful stand-in for the Notion API (version 2025-09-03: databases hold data sources),
// written from Notion's public API reference. Point the official SDK at it with
// new Client({ auth: "ntn_x", baseUrl: "<base>" }).
import { createHash } from "node:crypto";
import { dispatch, hmacHex, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

/** Verification token for `--forward notion=URL` deliveries (X-Notion-Signature). */
export const NOTION_VERIFICATION_TOKEN = "secret_understudy_notion_verification";

type C = { req: Req; sim: Sim; b: Json; q: URLSearchParams };

const ok = (body: Json): Res => ({ status: 200, body });
const fail = (status: number, code: string, message: string, sim?: Sim): Res => ({ status, body: { object: "error", status, code, message, request_id: sim ? uuid(sim) : "00000000-0000-4000-8000-000000000000" } });
const invalid = (sim: Sim, message: string) => fail(400, "validation_error", message, sim);
const missing = (sim: Sim, id: string) => fail(404, "object_not_found", `Could not find object with ID: ${id}. Make sure the relevant pages and databases are shared with your integration.`, sim);

function uuid(sim: Sim) {
  const h = createHash("sha1").update(`${sim.seed}:notion:${sim.next("uuid")}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Notion accepts ids with or without dashes. */
function norm(id: string) {
  const h = String(id).replace(/-/g, "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(h) ? `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` : String(id);
}

/** Notion rounds timestamps to the minute. */
const iso = (ms: number) => new Date(Math.floor(ms / 60000) * 60000).toISOString();

const ANN = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" };
const text = (t: string) => [{ type: "text", text: { content: t, link: null }, annotations: { ...ANN }, plain_text: t, href: null }];
const plain = (rt: Json[] = []) => rt.map((t) => t.plain_text).join("");
const isRes = (v: Json): v is Res => !!v && typeof v === "object" && !Array.isArray(v) && "status" in v && "body" in v && !("object" in v);

// ---------- rich text and properties ----------

const BLOCK_TYPES = ["paragraph", "heading_1", "heading_2", "heading_3", "bulleted_list_item", "numbered_list_item", "to_do", "quote", "code", "callout", "toggle", "divider"];

function richText(sim: Sim, input: Json, path: string): Json[] | Res {
  if (!Array.isArray(input)) return invalid(sim, `${path} should be an array, instead was \`${JSON.stringify(input)}\`.`);
  const out: Json[] = [];
  for (const [i, t] of input.entries()) {
    const content = t?.text?.content;
    if (typeof content !== "string") return invalid(sim, `${path}[${i}].text.content should be defined, instead was \`undefined\`.`);
    if (content.length > 2000) return invalid(sim, `${path}[${i}].text.content.length should be ≤ \`2000\`, instead was \`${content.length}\`.`);
    const link = t.text.link?.url ?? null;
    out.push({ type: "text", text: { content, link: link ? { url: link } : null }, annotations: { ...ANN, ...t.annotations }, plain_text: content, href: link });
  }
  return out;
}

/** Turn a page's input properties into stored values, checked against the schema. */
function properties(c: C, schema: Record<string, Json>, input: Json, creating: boolean): Record<string, Json> | Res {
  const out: Record<string, Json> = {};
  for (const [given, v] of Object.entries(input ?? {}) as [string, Json][]) {
    const name = schema[given] ? given : Object.keys(schema).find((k) => schema[k].id === given);
    if (!name) return invalid(c.sim, `${given} is not a property that exists.`);
    const def = schema[name];
    const path = `body.properties.${given}`;
    let value: Json;
    switch (def.type) {
      case "title":
      case "rich_text": {
        const rt = richText(c.sim, v?.[def.type] ?? v, `${path}.${def.type}`);
        if (isRes(rt)) return rt;
        value = rt;
        break;
      }
      case "number": {
        const n = v?.number !== undefined ? v.number : v;
        if (n !== null && typeof n !== "number") return invalid(c.sim, `${path}.number should be a number or \`null\`, instead was \`${JSON.stringify(n)}\`.`);
        value = n;
        break;
      }
      case "checkbox": {
        const b = v?.checkbox !== undefined ? v.checkbox : v;
        if (typeof b !== "boolean") return invalid(c.sim, `${path}.checkbox should be a boolean, instead was \`${JSON.stringify(b)}\`.`);
        value = b;
        break;
      }
      case "select":
      case "status": {
        const sel = v?.[def.type] !== undefined ? v[def.type] : v;
        if (sel === null) {
          value = null;
          break;
        }
        const found = def[def.type].options.find((o: Json) => o.name === sel?.name || o.id === sel?.id);
        if (!found && def.type === "status") return invalid(c.sim, `Invalid status option. Status option "${sel?.name}" does not exist.`);
        if (found) value = found;
        else {
          // Notion adds an unknown select option on write.
          value = { id: uuid(c.sim).slice(0, 4), name: String(sel?.name), color: "default" };
          def.select.options.push(value);
        }
        break;
      }
      case "multi_select": {
        const list = v?.multi_select ?? v;
        if (!Array.isArray(list)) return invalid(c.sim, `${path}.multi_select should be an array.`);
        value = list.map((sel: Json) => {
          let o = def.multi_select.options.find((x: Json) => x.name === sel?.name);
          if (!o) def.multi_select.options.push((o = { id: uuid(c.sim).slice(0, 4), name: String(sel?.name), color: "default" }));
          return o;
        });
        break;
      }
      case "date": {
        const d = v?.date !== undefined ? v.date : v;
        if (d !== null && (typeof d?.start !== "string" || Number.isNaN(Date.parse(d.start)))) return invalid(c.sim, `${path}.date.start should be a valid ISO 8601 date string.`);
        value = d === null ? null : { start: d.start, end: d.end ?? null, time_zone: d.time_zone ?? null };
        break;
      }
      case "url":
      case "email": {
        const s = v?.[def.type] !== undefined ? v[def.type] : v;
        if (s !== null && typeof s !== "string") return invalid(c.sim, `${path}.${def.type} should be a string or \`null\`.`);
        value = s;
        break;
      }
      default:
        return invalid(c.sim, `Cannot update property ${given} of type ${def.type}.`);
    }
    out[name] = value;
  }
  if (creating && !Object.keys(out).some((k) => schema[k].type === "title")) return invalid(c.sim, "Title is not provided.");
  return out;
}

function propertiesOut(schema: Record<string, Json>, values: Record<string, Json>) {
  const out: Record<string, Json> = {};
  for (const [name, def] of Object.entries(schema)) {
    const v = values[name];
    const empty = ["title", "rich_text", "multi_select"].includes(def.type) ? [] : def.type === "checkbox" ? false : null;
    out[name] = { id: def.id, type: def.type, [def.type]: v === undefined ? empty : v };
  }
  return out;
}

// ---------- records ----------

const userRef = (id: string) => ({ object: "user", id });
const botId = (sim: Sim) => Object.values(sim.table("users")).find((u) => u.type === "bot")?.id;
const PAGE_SCHEMA = { title: { id: "title", name: "title", type: "title", title: {} } };

/** A page's schema: its data source's, or a lone title for pages under pages. */
function schemaFor(sim: Sim, p: Json): Record<string, Json> {
  return p.parent.type === "data_source_id" ? sim.get("data_sources", p.parent.data_source_id).schema : PAGE_SCHEMA;
}

const titleName = (schema: Record<string, Json>) => Object.keys(schema).find((k) => schema[k].type === "title") ?? "title";
const slug = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "Untitled";

function pageOut(sim: Sim, p: Json) {
  const schema = schemaFor(sim, p);
  return {
    object: "page",
    id: p.id,
    created_time: p.created_time,
    last_edited_time: p.last_edited_time,
    created_by: userRef(p.created_by),
    last_edited_by: userRef(p.last_edited_by),
    cover: null,
    icon: p.icon ?? null,
    parent: p.parent,
    archived: p.in_trash,
    in_trash: p.in_trash,
    is_locked: false,
    properties: propertiesOut(schema, p.values),
    url: `https://www.notion.so/${slug(plain(p.values[titleName(schema)] ?? []))}-${p.id.replace(/-/g, "")}`,
    public_url: null,
  };
}

function blockOut(b: Json) {
  return {
    object: "block",
    id: b.id,
    parent: b.parent,
    created_time: b.created_time,
    last_edited_time: b.last_edited_time,
    created_by: userRef(b.created_by),
    last_edited_by: userRef(b.created_by),
    has_children: b.has_children,
    archived: b.in_trash,
    in_trash: b.in_trash,
    type: b.type,
    [b.type]: b.content,
  };
}

function dataSourceOut(ds: Json) {
  return {
    object: "data_source",
    id: ds.id,
    created_time: ds.created_time,
    last_edited_time: ds.created_time,
    properties: ds.schema,
    parent: { type: "database_id", database_id: ds.database_id },
    database_parent: ds.database_parent,
    title: ds.title,
    description: [],
    archived: false,
    in_trash: false,
    url: `https://www.notion.so/${ds.id.replace(/-/g, "")}`,
  };
}

function databaseOut(sim: Sim, db: Json) {
  return {
    object: "database",
    id: db.id,
    created_time: db.created_time,
    last_edited_time: db.created_time,
    title: db.title,
    description: [],
    parent: db.parent,
    is_inline: false,
    in_trash: false,
    archived: false,
    data_sources: db.data_sources.map((id: string) => ({ id, name: plain(sim.get("data_sources", id).title) })),
    url: `https://www.notion.so/${db.id.replace(/-/g, "")}`,
  };
}

// ---------- events ----------

function event(sim: Sim, type: string, entity: Json, data: Json = {}) {
  const body = { id: uuid(sim), timestamp: new Date(sim.clock).toISOString(), workspace_id: "understudy-workspace", type, authors: [userRef(botId(sim))], entity, data };
  sim.emit(
    type,
    body,
    sim.forwards.map((url) => ({ url, headers: (raw: string) => ({ "x-notion-signature": `sha256=${hmacHex(NOTION_VERIFICATION_TOKEN, raw)}` }) })),
  );
}

// ---------- blocks ----------

function makeBlocks(c: C, parent: Json, kids: Json, path = "body.children"): Json[] | Res {
  if (!Array.isArray(kids)) return invalid(c.sim, `${path} should be an array.`);
  if (kids.length > 100) return invalid(c.sim, `${path}.length should be ≤ \`100\`, instead was \`${kids.length}\`.`);
  const made: Json[] = [];
  for (const [i, ch] of kids.entries()) {
    const type = ch?.type ?? Object.keys(ch ?? {}).find((k) => BLOCK_TYPES.includes(k));
    if (!type || !BLOCK_TYPES.includes(type)) return invalid(c.sim, `${path}[${i}] should be a block object with one of: ${BLOCK_TYPES.join(", ")}.`);
    const raw = ch[type] ?? {};
    let content: Json = {};
    if (type !== "divider") {
      const rt = richText(c.sim, raw.rich_text ?? [], `${path}[${i}].${type}.rich_text`);
      if (isRes(rt)) return rt;
      content = { rich_text: rt, color: raw.color ?? "default" };
      if (type === "to_do") content.checked = raw.checked === true;
      if (type === "code") content.language = raw.language ?? "plain text";
    }
    made.push({ id: uuid(c.sim), parent, type, content, has_children: false, in_trash: false, created_time: iso(c.sim.clock), last_edited_time: iso(c.sim.clock), created_by: botId(c.sim), order: c.sim.next("block_order") });
  }
  return made;
}

function children(sim: Sim, parentId: string) {
  return Object.values(sim.table("blocks"))
    .filter((b) => (b.parent.page_id ?? b.parent.block_id) === parentId && !b.in_trash)
    .sort((a, b) => a.order - b.order);
}

function listOut(c: C, rows: Json[], type: string, start_cursor?: Json, page_size?: Json): Res {
  const size = page_size === undefined || page_size === null ? 100 : Number(page_size);
  if (!Number.isInteger(size) || size < 1 || size > 100) return invalid(c.sim, "body.page_size should be ≤ `100` and ≥ `1`.");
  let start = 0;
  if (start_cursor) {
    start = rows.findIndex((r) => r.id === norm(start_cursor));
    if (start < 0) return invalid(c.sim, "The start_cursor provided is invalid.");
  }
  const next = rows[start + size]?.id ?? null;
  return ok({ object: "list", results: rows.slice(start, start + size), next_cursor: next, has_more: !!next, type, [type]: {}, request_id: uuid(c.sim) });
}

// ---------- queries ----------

function emptyValue(v: Json, t?: string) {
  return v === undefined || v === null || (Array.isArray(v) && !v.length) || t === "";
}

function matchFilter(f: Json, page: Json, schema: Record<string, Json>): boolean | string {
  if (!f) return true;
  if (Array.isArray(f.and)) {
    for (const x of f.and) {
      const r = matchFilter(x, page, schema);
      if (r !== true) return r;
    }
    return true;
  }
  if (Array.isArray(f.or)) {
    let any = false;
    for (const x of f.or) {
      const r = matchFilter(x, page, schema);
      if (typeof r === "string") return r;
      any ||= r;
    }
    return any;
  }
  if (f.timestamp) {
    const t = Date.parse(page[f.timestamp]);
    const cond = f[f.timestamp] ?? {};
    if (cond.after) return t > Date.parse(cond.after);
    if (cond.before) return t < Date.parse(cond.before);
    return true;
  }
  const def = schema[f.property] ?? Object.values(schema).find((d: Json) => d.id === f.property);
  if (!def) return `Could not find property with name or id: ${f.property}`;
  const v = page.values[def.name];
  const cond = f[def.type] ?? f[Object.keys(f).find((k) => k !== "property")!] ?? {};
  const t = def.type === "title" || def.type === "rich_text" ? plain(v ?? []) : undefined;
  if (cond.is_empty) return emptyValue(v, t);
  if (cond.is_not_empty) return !emptyValue(v, t);
  switch (def.type) {
    case "title":
    case "rich_text":
      if (cond.equals !== undefined) return t === cond.equals;
      if (cond.does_not_equal !== undefined) return t !== cond.does_not_equal;
      if (cond.contains !== undefined) return (t ?? "").toLowerCase().includes(String(cond.contains).toLowerCase());
      if (cond.does_not_contain !== undefined) return !(t ?? "").toLowerCase().includes(String(cond.does_not_contain).toLowerCase());
      if (cond.starts_with !== undefined) return (t ?? "").startsWith(cond.starts_with);
      return true;
    case "number":
      if (cond.equals !== undefined) return v === cond.equals;
      if (cond.greater_than !== undefined) return typeof v === "number" && v > cond.greater_than;
      if (cond.less_than !== undefined) return typeof v === "number" && v < cond.less_than;
      if (cond.greater_than_or_equal_to !== undefined) return typeof v === "number" && v >= cond.greater_than_or_equal_to;
      if (cond.less_than_or_equal_to !== undefined) return typeof v === "number" && v <= cond.less_than_or_equal_to;
      return true;
    case "checkbox":
      if (cond.equals !== undefined) return (v ?? false) === cond.equals;
      if (cond.does_not_equal !== undefined) return (v ?? false) !== cond.does_not_equal;
      return true;
    case "select":
    case "status":
      if (cond.equals !== undefined) return v?.name === cond.equals;
      if (cond.does_not_equal !== undefined) return v?.name !== cond.does_not_equal;
      return true;
    case "multi_select":
      if (cond.contains !== undefined) return (v ?? []).some((o: Json) => o.name === cond.contains);
      if (cond.does_not_contain !== undefined) return !(v ?? []).some((o: Json) => o.name === cond.does_not_contain);
      return true;
    case "date": {
      const at = v?.start ? Date.parse(v.start) : NaN;
      if (cond.equals !== undefined) return v?.start?.slice(0, 10) === String(cond.equals).slice(0, 10);
      if (cond.before !== undefined) return at < Date.parse(cond.before);
      if (cond.after !== undefined) return at > Date.parse(cond.after);
      if (cond.on_or_before !== undefined) return at <= Date.parse(cond.on_or_before);
      if (cond.on_or_after !== undefined) return at >= Date.parse(cond.on_or_after);
      return true;
    }
    default:
      return true;
  }
}

function sortKey(page: Json, s: Json, schema: Record<string, Json>): Json {
  if (s.timestamp) return page[s.timestamp];
  const def = schema[s.property];
  const v = page.values[s.property];
  if (!def || v === undefined || v === null) return null;
  if (def.type === "title" || def.type === "rich_text") return plain(v).toLowerCase();
  if (def.type === "select" || def.type === "status") return def[def.type].options.findIndex((o: Json) => o.name === v.name);
  if (def.type === "date") return v.start;
  return v;
}

// ---------- routes ----------

function parentOf(c: C, parent: Json): { parent: Json; schema: Record<string, Json> } | Res {
  if (!parent || typeof parent !== "object") return invalid(c.sim, "body.parent should be an object, instead was `undefined`.");
  if (parent.page_id) {
    const p = c.sim.get("pages", norm(parent.page_id));
    if (!p) return missing(c.sim, parent.page_id);
    return { parent: { type: "page_id", page_id: p.id }, schema: PAGE_SCHEMA };
  }
  const dsId = parent.data_source_id ?? (parent.database_id ? c.sim.get("databases", norm(parent.database_id))?.data_sources[0] : undefined);
  if (parent.database_id && !dsId) return missing(c.sim, parent.database_id);
  if (!dsId) return invalid(c.sim, "body.parent.page_id should be defined, instead was `undefined`.");
  const ds = c.sim.get("data_sources", norm(dsId));
  if (!ds) return missing(c.sim, dsId);
  return { parent: { type: "data_source_id", data_source_id: ds.id, database_id: ds.database_id }, schema: ds.schema };
}

function createPage(c: C): Res {
  const where = parentOf(c, c.b.parent);
  if (isRes(where)) return where;
  const values = properties(c, where.schema, c.b.properties ?? {}, true);
  if (isRes(values)) return values;
  const id = uuid(c.sim);
  const made = c.b.children ? makeBlocks(c, { type: "page_id", page_id: id }, c.b.children) : [];
  if (isRes(made)) return made;
  const now = iso(c.sim.clock);
  const page = c.sim.put("pages", { id, parent: where.parent, values, icon: c.b.icon ?? null, in_trash: false, created_time: now, last_edited_time: now, created_by: botId(c.sim), last_edited_by: botId(c.sim) });
  if (where.parent.type === "page_id") {
    c.sim.put("blocks", { id, parent: where.parent, type: "child_page", content: { title: plain(values.title) }, has_children: false, in_trash: false, created_time: now, last_edited_time: now, created_by: botId(c.sim), order: c.sim.next("block_order") });
  }
  for (const b of made) c.sim.put("blocks", b);
  event(c.sim, "page.created", { id, type: "page" }, { parent: where.parent });
  return ok(pageOut(c.sim, page));
}

const archivedError = (sim: Sim) => invalid(sim, "Can't edit block that is archived. You must unarchive the block before editing.");

const routes: Route<C>[] = [
  ["GET", "/v1/users/me", (c) => ok({ ...c.sim.get("users", botId(c.sim)), bot: { owner: { type: "workspace", workspace: true }, workspace_name: "Harbor Labs" } })],
  ["GET", "/v1/users", (c) => listOut(c, Object.values(c.sim.table("users")), "user", c.q.get("start_cursor"), c.q.get("page_size"))],
  [
    "GET",
    "/v1/users/:id",
    (c, p) => {
      const u = c.sim.get("users", norm(p.id));
      return u ? ok(u) : missing(c.sim, p.id);
    },
  ],
  [
    "POST",
    "/v1/search",
    (c) => {
      const query = String(c.b.query ?? "").toLowerCase();
      const want = c.b.filter?.value;
      if (want && !["page", "data_source"].includes(want)) return invalid(c.sim, 'body.filter.value should be `"page"` or `"data_source"`.');
      const rows: Json[] = [];
      if (want !== "data_source") rows.push(...Object.values(c.sim.table("pages")).filter((p) => !p.in_trash && plain(p.values[titleName(schemaFor(c.sim, p))] ?? []).toLowerCase().includes(query)).map((p) => pageOut(c.sim, p)));
      if (want !== "page") rows.push(...Object.values(c.sim.table("data_sources")).filter((d) => plain(d.title).toLowerCase().includes(query)).map(dataSourceOut));
      const dir = c.b.sort?.direction === "ascending" ? 1 : -1;
      rows.sort((a, b) => (a.last_edited_time === b.last_edited_time ? 0 : a.last_edited_time < b.last_edited_time ? -dir : dir));
      return listOut(c, rows, "page_or_data_source", c.b.start_cursor, c.b.page_size);
    },
  ],

  // Databases and data sources
  [
    "GET",
    "/v1/databases/:id",
    (c, p) => {
      const db = c.sim.get("databases", norm(p.id));
      return db ? ok(databaseOut(c.sim, db)) : missing(c.sim, p.id);
    },
  ],
  [
    "GET",
    "/v1/data_sources/:id",
    (c, p) => {
      const ds = c.sim.get("data_sources", norm(p.id));
      return ds ? ok(dataSourceOut(ds)) : missing(c.sim, p.id);
    },
  ],
  [
    "POST",
    "/v1/data_sources/:id/query",
    (c, p) => {
      const ds = c.sim.get("data_sources", norm(p.id));
      if (!ds) return missing(c.sim, p.id);
      const all = Object.values(c.sim.table("pages")).filter((pg) => pg.parent.data_source_id === ds.id && !pg.in_trash);
      const verdicts = all.map((pg) => matchFilter(c.b.filter, pg, ds.schema));
      const bad = verdicts.find((v) => typeof v === "string");
      if (bad) return invalid(c.sim, bad as string);
      const sorts: Json[] = Array.isArray(c.b.sorts) && c.b.sorts.length ? c.b.sorts : [{ timestamp: "created_time", direction: "descending" }];
      for (const s of sorts) if (s.property && !ds.schema[s.property]) return invalid(c.sim, `Could not find sort property with name or id: ${s.property}`);
      const rows = all
        .filter((_, i) => verdicts[i] === true)
        .sort((a, b) => {
          for (const s of sorts) {
            const x = sortKey(a, s, ds.schema);
            const y = sortKey(b, s, ds.schema);
            if (x === y) continue;
            if (x === null) return 1;
            if (y === null) return -1;
            return (x < y ? -1 : 1) * (s.direction === "descending" ? -1 : 1);
          }
          return 0;
        });
      return listOut(c, rows.map((pg) => pageOut(c.sim, pg)), "page_or_data_source", c.b.start_cursor, c.b.page_size);
    },
  ],

  // Pages
  ["POST", "/v1/pages", (c) => createPage(c)],
  [
    "GET",
    "/v1/pages/:id",
    (c, p) => {
      const pg = c.sim.get("pages", norm(p.id));
      return pg ? ok(pageOut(c.sim, pg)) : missing(c.sim, p.id);
    },
  ],
  [
    "PATCH",
    "/v1/pages/:id",
    (c, p) => {
      const pg = c.sim.get("pages", norm(p.id));
      if (!pg) return missing(c.sim, p.id);
      const trash = c.b.in_trash ?? c.b.archived;
      if (pg.in_trash && trash !== false) return archivedError(c.sim);
      const values = properties(c, schemaFor(c.sim, pg), c.b.properties ?? {}, false);
      if (isRes(values)) return values;
      Object.assign(pg.values, values);
      if (c.b.icon !== undefined) pg.icon = c.b.icon;
      if (trash !== undefined) pg.in_trash = trash === true;
      pg.last_edited_time = iso(c.sim.clock);
      event(c.sim, trash === true ? "page.deleted" : trash === false ? "page.undeleted" : "page.properties_updated", { id: pg.id, type: "page" }, { updated_properties: Object.keys(values) });
      return ok(pageOut(c.sim, pg));
    },
  ],

  // Blocks
  [
    "GET",
    "/v1/blocks/:id",
    (c, p) => {
      const b = c.sim.get("blocks", norm(p.id));
      return b ? ok(blockOut(b)) : missing(c.sim, p.id);
    },
  ],
  [
    "GET",
    "/v1/blocks/:id/children",
    (c, p) => {
      const id = norm(p.id);
      if (!c.sim.get("pages", id) && !c.sim.get("blocks", id)) return missing(c.sim, p.id);
      return listOut(c, children(c.sim, id).map(blockOut), "block", c.q.get("start_cursor"), c.q.get("page_size"));
    },
  ],
  [
    "PATCH",
    "/v1/blocks/:id/children",
    (c, p) => {
      const id = norm(p.id);
      const page = c.sim.get("pages", id);
      const block = c.sim.get("blocks", id);
      if (!page && !block) return missing(c.sim, p.id);
      if ((page ?? block).in_trash) return archivedError(c.sim);
      const made = makeBlocks(c, page ? { type: "page_id", page_id: id } : { type: "block_id", block_id: id }, c.b.children);
      if (isRes(made)) return made;
      if (c.b.after) {
        const at = children(c.sim, id).find((s) => s.id === norm(c.b.after));
        if (!at) return invalid(c.sim, `Could not find block with ID: ${c.b.after}.`);
        // Slot the new blocks between `after` and the next sibling.
        made.forEach((b, i) => (b.order = at.order + (i + 1) / (made.length + 1)));
      }
      for (const b of made) c.sim.put("blocks", b);
      if (block && !page) block.has_children = true;
      event(c.sim, "page.content_updated", { id: page ? id : (block.parent.page_id ?? id), type: "page" });
      return listOut(c, made.map(blockOut), "block");
    },
  ],
  [
    "PATCH",
    "/v1/blocks/:id",
    (c, p) => {
      const b = c.sim.get("blocks", norm(p.id));
      if (!b) return missing(c.sim, p.id);
      const trash = c.b.in_trash ?? c.b.archived;
      if (b.in_trash && trash !== false) return archivedError(c.sim);
      const raw = c.b[b.type];
      if (raw?.rich_text && b.content.rich_text) {
        const rt = richText(c.sim, raw.rich_text, `body.${b.type}.rich_text`);
        if (isRes(rt)) return rt;
        b.content.rich_text = rt;
      }
      if (b.type === "to_do" && raw?.checked !== undefined) b.content.checked = raw.checked === true;
      if (trash !== undefined) b.in_trash = trash === true;
      b.last_edited_time = iso(c.sim.clock);
      return ok(blockOut(b));
    },
  ],
  [
    "DELETE",
    "/v1/blocks/:id",
    (c, p) => {
      const b = c.sim.get("blocks", norm(p.id));
      if (!b) return missing(c.sim, p.id);
      b.in_trash = true;
      const pg = c.sim.get("pages", b.id);
      if (pg) pg.in_trash = true;
      return ok(blockOut(b));
    },
  ],

  // Comments
  [
    "POST",
    "/v1/comments",
    (c) => {
      const pageId = c.b.parent?.page_id ? norm(c.b.parent.page_id) : undefined;
      const discussion = c.b.discussion_id;
      if (!pageId && !discussion) return invalid(c.sim, "body.parent should be defined, or body.discussion_id should be defined.");
      if (pageId && !c.sim.get("pages", pageId)) return missing(c.sim, c.b.parent.page_id);
      const prior = discussion ? Object.values(c.sim.table("comments")).find((x) => x.discussion_id === discussion) : undefined;
      if (discussion && !prior) return missing(c.sim, discussion);
      const rt = richText(c.sim, c.b.rich_text, "body.rich_text");
      if (isRes(rt)) return rt;
      const x = c.sim.put("comments", {
        object: "comment",
        id: uuid(c.sim),
        parent: prior ? prior.parent : { type: "page_id", page_id: pageId },
        discussion_id: prior ? prior.discussion_id : uuid(c.sim),
        created_time: iso(c.sim.clock),
        last_edited_time: iso(c.sim.clock),
        created_by: userRef(botId(c.sim)),
        rich_text: rt,
      });
      event(c.sim, "comment.created", { id: x.id, type: "comment" }, { page_id: x.parent.page_id });
      return ok(x);
    },
  ],
  [
    "GET",
    "/v1/comments",
    (c) => {
      const id = c.q.get("block_id");
      if (!id) return invalid(c.sim, "block_id should be defined, instead was `undefined`.");
      if (!c.sim.get("pages", norm(id)) && !c.sim.get("blocks", norm(id))) return missing(c.sim, id);
      return listOut(c, Object.values(c.sim.table("comments")).filter((x) => x.parent.page_id === norm(id)), "comment", c.q.get("start_cursor"), c.q.get("page_size"));
    },
  ],
];

// ---------- scenarios ----------

function seedUser(sim: Sim, name: string, extra: Json) {
  return sim.put("users", { object: "user", id: uuid(sim), name, avatar_url: null, ...extra });
}

function seedPage(sim: Sim, title: string, blocks: [string, string][] = []) {
  const id = uuid(sim);
  const now = iso(sim.clock);
  sim.put("pages", { id, parent: { type: "workspace", workspace: true }, values: { title: text(title) }, icon: null, in_trash: false, created_time: now, last_edited_time: now, created_by: botId(sim), last_edited_by: botId(sim) });
  for (const [type, t] of blocks) {
    sim.put("blocks", { id: uuid(sim), parent: { type: "page_id", page_id: id }, type, content: { rich_text: text(t), color: "default", ...(type === "to_do" ? { checked: false } : {}) }, has_children: false, in_trash: false, created_time: now, last_edited_time: now, created_by: botId(sim), order: sim.next("block_order") });
  }
  return id;
}

const opt = (name: string, color: string) => ({ id: createHash("md5").update(name).digest("hex").slice(0, 4), name, color });

export const notion: Vendor = {
  name: "notion",
  title: "Notion",
  defaultPort: 4015,
  connect: (url) => `new Client({ auth: "ntn_understudy", baseUrl: "${url}" })`,
  parseBody(raw) {
    return raw ? JSON.parse(raw) : {};
  },
  async handle(req, sim) {
    if (!/^Bearer (secret_|ntn_)\w+/.test(String(req.headers.authorization ?? ""))) return fail(401, "unauthorized", "API token is invalid.", sim);
    if (!req.headers["notion-version"]) return fail(400, "missing_version", "Notion-Version header failed validation: Notion-Version header should be defined, instead was `undefined`.", sim);
    return (await dispatch(routes, req.method, req.path, { req, sim, b: req.body ?? {}, q: req.query })) ?? fail(400, "invalid_request_url", "Invalid request URL.", sim);
  },
  pageParam: { name: "page_size", default: 100 },
  rateLimit: { requests: 3, perMs: 1000, status: 429, note: "Notion's average, 3 requests per second" },
  rejected(status, sim) {
    if (status === 401) return fail(401, "unauthorized", "API token is invalid.", sim);
    if (status === 429) return fail(429, "rate_limited", "You have been rate limited. Please try again in a few minutes.", sim);
    if (status === 409) return fail(409, "conflict_error", "Conflict occurred while saving. Please try again.", sim);
    return fail(status, status >= 500 ? "internal_server_error" : "invalid_request", "Unexpected error occurred.", sim);
  },
  scenarios: {
    empty: {
      description: "The integration's bot, one person, and a Getting started page shared with the integration.",
      load(sim) {
        seedUser(sim, "understudy", { type: "bot", bot: {} });
        seedUser(sim, "Ada Park", { type: "person", person: { email: "ada@harbor.example" } });
        seedPage(sim, "Getting started", [["paragraph", "Pages shared with the integration appear here."]]);
      },
    },
    tracker: {
      description: "Harbor Labs: an engineering wiki page with blocks and a comment, and a Bug tracker database with 4 bugs (status, priority, points, due date, fixed).",
      load(sim) {
        seedUser(sim, "understudy", { type: "bot", bot: {} });
        seedUser(sim, "Ada Park", { type: "person", person: { email: "ada@harbor.example" } });
        seedUser(sim, "Ben Ortiz", { type: "person", person: { email: "ben@harbor.example" } });
        const wiki = seedPage(sim, "Engineering wiki", [
          ["heading_1", "On-call"],
          ["paragraph", "Page the on-call engineer for anything customer facing."],
          ["to_do", "Write the export runbook"],
        ]);
        sim.put("comments", { object: "comment", id: uuid(sim), parent: { type: "page_id", page_id: wiki }, discussion_id: uuid(sim), created_time: iso(sim.clock), last_edited_time: iso(sim.clock), created_by: userRef(botId(sim)), rich_text: text("Runbook draft is in progress.") });
        const dbId = uuid(sim);
        const dsId = uuid(sim);
        sim.put("databases", { id: dbId, title: text("Bug tracker"), parent: { type: "page_id", page_id: wiki }, data_sources: [dsId], created_time: iso(sim.clock) });
        const ds = sim.put("data_sources", {
          id: dsId,
          database_id: dbId,
          database_parent: { type: "page_id", page_id: wiki },
          title: text("Bug tracker"),
          created_time: iso(sim.clock),
          schema: {
            Name: { id: "title", name: "Name", type: "title", title: {} },
            Status: { id: "stat", name: "Status", type: "status", status: { options: [opt("Not started", "default"), opt("In progress", "blue"), opt("Done", "green")], groups: [] } },
            Priority: { id: "prio", name: "Priority", type: "select", select: { options: [opt("P0", "red"), opt("P1", "orange"), opt("P2", "gray")] } },
            Points: { id: "pnts", name: "Points", type: "number", number: { format: "number" } },
            Due: { id: "due_", name: "Due", type: "date", date: {} },
            Fixed: { id: "fixd", name: "Fixed", type: "checkbox", checkbox: {} },
          },
        });
        const bug = (name: string, status: string, prio: string, points: number, due: string | null, fixed: boolean) => {
          sim.clock += 3_600_000;
          const now = iso(sim.clock);
          const find = (prop: string, n: string) => ds.schema[prop][ds.schema[prop].type].options.find((o: Json) => o.name === n);
          sim.put("pages", {
            id: uuid(sim),
            parent: { type: "data_source_id", data_source_id: dsId, database_id: dbId },
            values: { Name: text(name), Status: find("Status", status), Priority: find("Priority", prio), Points: points, Due: due ? { start: due, end: null, time_zone: null } : null, Fixed: fixed },
            icon: null,
            in_trash: false,
            created_time: now,
            last_edited_time: now,
            created_by: botId(sim),
            last_edited_by: botId(sim),
          });
        };
        bug("CSV export times out over 50 MB", "In progress", "P0", 5, "2026-01-05", false);
        bug("SSO redirect drops the state param", "Done", "P1", 3, "2026-01-02", true);
        bug("Dark mode contrast on charts", "Not started", "P2", 2, null, false);
        bug("Webhook retries double-charge", "Not started", "P0", 8, "2026-01-03", false);
      },
    },
  },
};
