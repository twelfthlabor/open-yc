// A local, stateful stand-in for the Airtable Web API, written from Airtable's public API reference,
// including a real parser and evaluator for the filterByFormula subset agents use most.
// Point the official SDK at it with new Airtable({ apiKey: "pat_x", endpointUrl: "<base>" }).
import { createHmac } from "node:crypto";
import { decodeForm } from "../core/form.ts";
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

/** MAC secret (base64) for `--forward airtable=URL` notifications (X-Airtable-Content-MAC). */
export const AIRTABLE_MAC_SECRET = Buffer.from("understudy-airtable-mac-secret").toString("base64");

type C = { req: Req; sim: Sim; b: Json; q: Json };

const ok = (body: Json): Res => ({ status: 200, body });
const err = (status: number, type: string, message?: string): Res => ({ status, body: { error: message === undefined ? type : { type, message } } });
const unprocessable = (type: string, message: string) => err(422, type, message);

// ---------- formulas ----------

type Tok = { t: "num" | "str" | "field" | "id" | "op" | "(" | ")" | ","; v: string };

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) i++;
    else if (ch === "{") {
      const j = src.indexOf("}", i);
      if (j < 0) throw new Error("unclosed {");
      out.push({ t: "field", v: src.slice(i + 1, j) });
      i = j + 1;
    } else if (ch === '"' || ch === "'") {
      let j = i + 1;
      let s = "";
      while (j < src.length && src[j] !== ch) {
        if (src[j] === "\\" && j + 1 < src.length) j++;
        s += src[j++];
      }
      if (j >= src.length) throw new Error("unclosed string");
      out.push({ t: "str", v: s });
      i = j + 1;
    } else if (/[0-9.]/.test(ch)) {
      const m = /^[0-9]*\.?[0-9]+/.exec(src.slice(i))!;
      out.push({ t: "num", v: m[0] });
      i += m[0].length;
    } else if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!;
      out.push({ t: "id", v: m[0] });
      i += m[0].length;
    } else if (ch === "(" || ch === ")" || ch === ",") {
      out.push({ t: ch, v: ch });
      i++;
    } else {
      const m = /^(!=|<=|>=|=|<|>|&|\+|-|\*|\/)/.exec(src.slice(i));
      if (!m) throw new Error(`unexpected "${ch}"`);
      out.push({ t: "op", v: m[0] });
      i += m[0].length;
    }
  }
  return out;
}

type Node = { k: "lit"; v: Json } | { k: "field"; name: string } | { k: "call"; fn: string; args: Node[] } | { k: "bin"; op: string; a: Node; b: Node } | { k: "neg"; a: Node };

const PREC: Record<string, number> = { "=": 1, "!=": 1, "<": 1, ">": 1, "<=": 1, ">=": 1, "&": 2, "+": 3, "-": 3, "*": 4, "/": 4 };

function parse(src: string): Node {
  const toks = lex(src);
  let p = 0;
  const peek = () => toks[p];
  const expr = (min: number): Node => {
    let left = unary();
    for (;;) {
      const t = peek();
      if (!t || t.t !== "op" || PREC[t.v] < min) return left;
      p++;
      left = { k: "bin", op: t.v, a: left, b: expr(PREC[t.v] + 1) };
    }
  };
  const unary = (): Node => {
    const t = toks[p++];
    if (!t) throw new Error("unexpected end");
    if (t.t === "op" && t.v === "-") return { k: "neg", a: unary() };
    if (t.t === "num") return { k: "lit", v: Number(t.v) };
    if (t.t === "str") return { k: "lit", v: t.v };
    if (t.t === "field") return { k: "field", name: t.v };
    if (t.t === "(") {
      const e = expr(0);
      if (toks[p++]?.t !== ")") throw new Error("missing )");
      return e;
    }
    if (t.t === "id") {
      if (peek()?.t !== "(") return { k: "field", name: t.v };
      p++;
      const args: Node[] = [];
      if (peek()?.t !== ")") {
        for (;;) {
          args.push(expr(0));
          if (peek()?.t === ",") p++;
          else break;
        }
      }
      if (toks[p++]?.t !== ")") throw new Error("missing )");
      return { k: "call", fn: t.v.toUpperCase(), args };
    }
    throw new Error(`unexpected "${t.v}"`);
  };
  const tree = expr(0);
  if (p < toks.length) throw new Error(`unexpected "${toks[p].v}"`);
  return tree;
}

function fieldsIn(n: Node, out = new Set<string>()): Set<string> {
  if (n.k === "field") out.add(n.name);
  else if (n.k === "call") n.args.forEach((a) => fieldsIn(a, out));
  else if (n.k === "bin") {
    fieldsIn(n.a, out);
    fieldsIn(n.b, out);
  } else if (n.k === "neg") fieldsIn(n.a, out);
  return out;
}

const truthy = (v: Json) => !(v === null || v === undefined || v === "" || v === 0 || v === false || (Array.isArray(v) && !v.length));
const str = (v: Json): string => (v === null || v === undefined ? "" : Array.isArray(v) ? v.join(", ") : typeof v === "boolean" ? (v ? "1" : "0") : String(v));
const num = (v: Json): number => (typeof v === "number" ? v : typeof v === "boolean" ? Number(v) : v === "" || v === null || v === undefined ? 0 : Number(v));

const FUNCS: Record<string, (args: Json[], ctx: { now: number; id: string }) => Json> = {
  AND: (a) => a.every(truthy),
  OR: (a) => a.some(truthy),
  NOT: (a) => !truthy(a[0]),
  IF: (a) => (truthy(a[0]) ? a[1] : (a[2] ?? "")),
  TRUE: () => true,
  FALSE: () => false,
  BLANK: () => "",
  FIND: (a) => str(a[1]).indexOf(str(a[0]), Math.max(0, num(a[2] ?? 1) - 1)) + 1,
  SEARCH: (a) => {
    const i = str(a[1]).toLowerCase().indexOf(str(a[0]).toLowerCase());
    return i < 0 ? "" : i + 1;
  },
  LOWER: (a) => str(a[0]).toLowerCase(),
  UPPER: (a) => str(a[0]).toUpperCase(),
  LEN: (a) => str(a[0]).length,
  TRIM: (a) => str(a[0]).trim(),
  CONCATENATE: (a) => a.map(str).join(""),
  ARRAYJOIN: (a) => (Array.isArray(a[0]) ? a[0].join(a[1] ?? ", ") : str(a[0])),
  RECORD_ID: (_a, ctx) => ctx.id,
  TODAY: (_a, ctx) => new Date(ctx.now).toISOString().slice(0, 10),
  NOW: (_a, ctx) => new Date(ctx.now).toISOString(),
  IS_BEFORE: (a) => Date.parse(str(a[0])) < Date.parse(str(a[1])),
  IS_AFTER: (a) => Date.parse(str(a[0])) > Date.parse(str(a[1])),
  IS_SAME: (a) => str(a[0]).slice(0, 10) === str(a[1]).slice(0, 10),
  DATETIME_DIFF: (a) => {
    const per: Record<string, number> = { milliseconds: 1, seconds: 1e3, minutes: 6e4, hours: 36e5, days: 864e5, weeks: 6048e5 };
    return Math.trunc((Date.parse(str(a[0])) - Date.parse(str(a[1]))) / (per[str(a[2] ?? "seconds").toLowerCase()] ?? 1e3));
  },
};

function evaluate(n: Node, rec: Json, ctx: { now: number; id: string }): Json {
  switch (n.k) {
    case "lit":
      return n.v;
    case "field":
      return rec[n.name] ?? "";
    case "neg":
      return -num(evaluate(n.a, rec, ctx));
    case "call": {
      const fn = FUNCS[n.fn];
      if (!fn) throw new Error(`unknown function ${n.fn}`);
      return fn(n.args.map((a) => evaluate(a, rec, ctx)), ctx);
    }
    case "bin": {
      const a = evaluate(n.a, rec, ctx);
      const b = evaluate(n.b, rec, ctx);
      const numeric = (typeof a === "number" || typeof b === "number") && a !== "" && b !== "";
      switch (n.op) {
        case "=":
          return numeric ? num(a) === num(b) : str(a) === str(b);
        case "!=":
          return numeric ? num(a) !== num(b) : str(a) !== str(b);
        case "<":
          return numeric ? num(a) < num(b) : str(a) < str(b);
        case ">":
          return numeric ? num(a) > num(b) : str(a) > str(b);
        case "<=":
          return numeric ? num(a) <= num(b) : str(a) <= str(b);
        case ">=":
          return numeric ? num(a) >= num(b) : str(a) >= str(b);
        case "&":
          return str(a) + str(b);
        case "+":
          return num(a) + num(b);
        case "-":
          return num(a) - num(b);
        case "*":
          return num(a) * num(b);
        default:
          return num(b) === 0 ? "#ERROR!" : num(a) / num(b);
      }
    }
  }
}

// ---------- fields and records ----------

const isRes = (v: Json): v is Res => !!v && typeof v === "object" && !Array.isArray(v) && "status" in v && "body" in v && !("table" in v);

function tableOf(c: C, baseId: string, ref: string): { base: Json; table: Json } | Res {
  const base = c.sim.get("bases", baseId);
  if (!base) return err(404, "NOT_FOUND");
  const name = decodeURIComponent(ref);
  const table = base.tables.find((t: Json) => t.id === name || t.name === name);
  if (!table) return err(404, "TABLE_NOT_FOUND", `Could not find table ${name} in application ${baseId}`);
  return { base, table };
}

/** Validate and convert input fields for a table. */
function convert(c: C, table: Json, input: Json, typecast: boolean): Record<string, Json> | Res {
  if (!input || typeof input !== "object" || Array.isArray(input)) return unprocessable("INVALID_REQUEST_MISSING_FIELDS", 'Could not find field "fields" in the request body');
  const out: Record<string, Json> = {};
  for (const [name, raw] of Object.entries(input) as [string, Json][]) {
    const f = table.fields.find((x: Json) => x.name === name || x.id === name);
    if (!f) return unprocessable("UNKNOWN_FIELD_NAME", `Unknown field name: "${name}"`);
    const bad = () => unprocessable("INVALID_VALUE_FOR_COLUMN", `Field "${f.name}" cannot accept the provided value`);
    let v: Json = raw;
    if (v === null || v === "" || v === undefined) {
      out[f.name] = null;
      continue;
    }
    switch (f.type) {
      case "singleLineText":
      case "multilineText":
      case "email":
      case "url":
        if (typeof v !== "string") {
          if (!typecast) return bad();
          v = String(v);
        }
        if (f.type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return bad();
        break;
      case "number":
        if (typeof v !== "number") {
          if (!typecast || Number.isNaN(Number(v))) return bad();
          v = Number(v);
        }
        break;
      case "checkbox":
        if (typeof v !== "boolean") {
          if (!typecast) return bad();
          v = truthy(v) && v !== "false";
        }
        break;
      case "date":
        if (typeof v !== "string" || Number.isNaN(Date.parse(v))) return bad();
        v = v.slice(0, 10);
        break;
      case "singleSelect":
      case "multipleSelects": {
        const names = f.type === "singleSelect" ? [v] : Array.isArray(v) ? v : typecast ? String(v).split(",").map((s) => s.trim()) : null;
        if (!names) return bad();
        for (const opt of names) {
          if (typeof opt !== "string") return bad();
          if (!f.options.choices.some((ch: Json) => ch.name === opt)) {
            if (!typecast) return unprocessable("INVALID_MULTIPLE_CHOICE_OPTIONS", `Insufficient permissions to create new select option ""${opt}""`);
            f.options.choices.push({ id: c.sim.id("sel", 14, ""), name: opt, color: "grayLight2" });
          }
        }
        v = f.type === "singleSelect" ? names[0] : names;
        break;
      }
    }
    out[f.name] = v;
  }
  return out;
}

/** Airtable leaves empty fields out of responses. */
function recordOut(r: Json, only?: string[]) {
  const fields: Record<string, Json> = {};
  for (const [k, v] of Object.entries(r.fields) as [string, Json][]) {
    if (only && !only.includes(k)) continue;
    if (v === null || v === false || v === "" || (Array.isArray(v) && !v.length)) continue;
    fields[k] = v;
  }
  return { id: r.id, createdTime: r.createdTime, fields };
}

const tableRecords = (sim: Sim, table: Json) => Object.values(sim.table("records")).filter((r) => r.table === table.id);

function notify(sim: Sim, base: Json, table: Json, action: string, recs: Json[]) {
  const key = Buffer.from(AIRTABLE_MAC_SECRET, "base64");
  sim.emit(
    `record.${action}`,
    { base: { id: base.id }, table: { id: table.id, name: table.name }, action, records: recs.map((r) => recordOut(r)), timestamp: new Date(sim.clock).toISOString() },
    sim.forwards.map((url) => ({ url, headers: (raw: string) => ({ "x-airtable-content-mac": `hmac-sha256=${createHmac("sha256", key).update(raw).digest("hex")}` }) })),
  );
}

function list(c: C, base: Json, table: Json, q: Json): Res {
  const pageSize = q.pageSize === undefined ? 100 : Number(q.pageSize);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) return unprocessable("INVALID_REQUEST_UNKNOWN", "Invalid request: parameter validation failed. Check your request data.");
  if (q.view !== undefined && !table.views.some((v: Json) => v.name === q.view || v.id === q.view)) return unprocessable("VIEW_NAME_NOT_FOUND", `Could not find view ${q.view} in table ${table.name}`);
  let rows = tableRecords(c.sim, table);
  if (q.filterByFormula) {
    let tree: Node;
    try {
      tree = parse(String(q.filterByFormula));
    } catch {
      return unprocessable("INVALID_FILTER_BY_FORMULA", "The formula for filtering records is invalid: Invalid formula. Please check your formula text.");
    }
    const unknown = [...fieldsIn(tree)].filter((f) => !table.fields.some((x: Json) => x.name === f));
    if (unknown.length) return unprocessable("INVALID_FILTER_BY_FORMULA", `The formula for filtering records is invalid: Unknown field names: ${unknown.join(", ")}`);
    try {
      rows = rows.filter((r) => truthy(evaluate(tree, r.fields, { now: c.sim.clock, id: r.id })));
    } catch (e) {
      return unprocessable("INVALID_FILTER_BY_FORMULA", `The formula for filtering records is invalid: ${(e as Error).message}`);
    }
  }
  const sorts: Json[] = Array.isArray(q.sort) ? q.sort : [];
  for (const s of sorts) if (!table.fields.some((f: Json) => f.name === s.field)) return unprocessable("UNKNOWN_FIELD_NAME", `Unknown field name: "${s.field}"`);
  if (sorts.length) {
    rows.sort((a, b) => {
      for (const s of sorts) {
        const x = a.fields[s.field] ?? null;
        const y = b.fields[s.field] ?? null;
        if (x === y) continue;
        if (x === null) return 1;
        if (y === null) return -1;
        return (x < y ? -1 : 1) * (s.direction === "desc" ? -1 : 1);
      }
      return 0;
    });
  }
  if (q.maxRecords !== undefined) rows = rows.slice(0, Number(q.maxRecords));
  const fields: string[] | undefined = q.fields ? (Array.isArray(q.fields) ? q.fields : [q.fields]) : undefined;
  if (fields) for (const f of fields) if (!table.fields.some((x: Json) => x.name === f)) return unprocessable("UNKNOWN_FIELD_NAME", `Unknown field name: "${f}"`);
  let start = 0;
  if (q.offset) {
    start = rows.findIndex((r) => r.id === String(q.offset).split("/")[1]);
    if (start < 0) return unprocessable("LIST_RECORDS_ITERATOR_NOT_AVAILABLE", "The offset is no longer valid. Restart the listing.");
  }
  const next = rows[start + pageSize];
  return ok({ records: rows.slice(start, start + pageSize).map((r) => recordOut(r, fields)), ...(next ? { offset: `itr${base.id.slice(3, 10)}/${next.id}` } : {}) });
}

function create(c: C, base: Json, table: Json): Res {
  const many = Array.isArray(c.b.records);
  const items: Json[] = many ? c.b.records : [{ fields: c.b.fields }];
  if (!items.length) return unprocessable("INVALID_RECORDS", "No records provided.");
  if (items.length > 10) return unprocessable("INVALID_RECORDS", "You can only create up to 10 records per request.");
  const converted: Record<string, Json>[] = [];
  for (const it of items) {
    const f = convert(c, table, it?.fields, c.b.typecast === true);
    if (isRes(f)) return f;
    converted.push(f);
  }
  const made = converted.map((fields) => c.sim.put("records", { id: c.sim.id("rec", 14, ""), table: table.id, createdTime: new Date(c.sim.clock).toISOString(), fields }));
  notify(c.sim, base, table, "created", made);
  return ok(many ? { records: made.map((r) => recordOut(r)) } : recordOut(made[0]));
}

function update(c: C, base: Json, table: Json, replace: boolean, id?: string): Res {
  const items: Json[] = id ? [{ id, fields: c.b.fields }] : Array.isArray(c.b.records) ? c.b.records : [];
  if (!items.length) return unprocessable("INVALID_RECORDS", "No records provided.");
  if (items.length > 10) return unprocessable("INVALID_RECORDS", "You can only update up to 10 records per request.");
  const plan: [Json, Record<string, Json>][] = [];
  for (const it of items) {
    const r = c.sim.get("records", String(it?.id));
    if (!r || r.table !== table.id) return err(404, "NOT_FOUND", `Could not find record ${it?.id}`);
    const f = convert(c, table, it.fields, c.b.typecast === true);
    if (isRes(f)) return f;
    plan.push([r, f]);
  }
  for (const [r, f] of plan) r.fields = replace ? f : { ...r.fields, ...f };
  notify(c.sim, base, table, "updated", plan.map(([r]) => r));
  return ok(id ? recordOut(plan[0][0]) : { records: plan.map(([r]) => recordOut(r)) });
}

function destroy(c: C, base: Json, table: Json, ids: string[]): Res {
  if (!ids.length) return unprocessable("INVALID_RECORDS", "No records provided.");
  if (ids.length > 10) return unprocessable("INVALID_RECORDS", "You can only delete up to 10 records per request.");
  for (const id of ids) {
    const r = c.sim.get("records", id);
    if (!r || r.table !== table.id) return err(404, "NOT_FOUND", `Could not find record ${id}`);
  }
  const gone = ids.map((id) => c.sim.get("records", id));
  for (const id of ids) delete c.sim.table("records")[id];
  notify(c.sim, base, table, "deleted", gone);
  return ok({ records: ids.map((id) => ({ id, deleted: true })) });
}

function withTable(fn: (c: C, base: Json, table: Json, p: Record<string, string>) => Res) {
  return (c: C, p: Record<string, string>) => {
    const bt = tableOf(c, p.base, p.table);
    return isRes(bt) ? bt : fn(c, bt.base, bt.table, p);
  };
}

const idList = (v: Json): string[] => (v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);

const routes: Route<C>[] = [
  ["GET", "/v0/meta/whoami", () => ok({ id: "usrUnderstudyAgent", scopes: ["data.records:read", "data.records:write", "schema.bases:read"] })],
  ["GET", "/v0/meta/bases", (c) => ok({ bases: Object.values(c.sim.table("bases")).map((b) => ({ id: b.id, name: b.name, permissionLevel: "create" })) })],
  [
    "GET",
    "/v0/meta/bases/:base/tables",
    (c, p) => {
      const base = c.sim.get("bases", p.base);
      return base ? ok({ tables: base.tables }) : err(404, "NOT_FOUND");
    },
  ],
  ["GET", "/v0/:base/:table", withTable((c, base, table) => list(c, base, table, c.q))],
  ["POST", "/v0/:base/:table/listRecords", withTable((c, base, table) => list(c, base, table, c.b))],
  ["POST", "/v0/:base/:table", withTable((c, base, table) => create(c, base, table))],
  ["PATCH", "/v0/:base/:table", withTable((c, base, table) => update(c, base, table, false))],
  ["PUT", "/v0/:base/:table", withTable((c, base, table) => update(c, base, table, true))],
  ["DELETE", "/v0/:base/:table", withTable((c, base, table) => destroy(c, base, table, idList(c.q.records)))],
  [
    "GET",
    "/v0/:base/:table/:id",
    withTable((c, _b, table, p) => {
      const r = c.sim.get("records", p.id);
      return r && r.table === table.id ? ok(recordOut(r)) : err(404, "NOT_FOUND", `Could not find record ${p.id}`);
    }),
  ],
  ["PATCH", "/v0/:base/:table/:id", withTable((c, base, table, p) => update(c, base, table, false, p.id))],
  ["PUT", "/v0/:base/:table/:id", withTable((c, base, table, p) => update(c, base, table, true, p.id))],
  [
    "DELETE",
    "/v0/:base/:table/:id",
    withTable((c, base, table, p) => {
      const res = destroy(c, base, table, [p.id]);
      return res.status === 200 ? ok({ id: p.id, deleted: true }) : res;
    }),
  ],
];

// ---------- scenarios ----------

function makeBase(sim: Sim, id: string, name: string, tables: { name: string; fields: [string, string, string[]?][] }[]) {
  return sim.put("bases", {
    id,
    name,
    tables: tables.map((t) => {
      const fields = t.fields.map(([fname, type, choices]) => ({
        id: sim.id("fld", 14, ""),
        name: fname,
        type,
        ...(choices ? { options: { choices: choices.map((ch) => ({ id: sim.id("sel", 14, ""), name: ch, color: "blueLight2" })) } } : {}),
      }));
      return { id: sim.id("tbl", 14, ""), name: t.name, primaryFieldId: fields[0].id, fields, views: [{ id: sim.id("viw", 14, ""), name: "Grid view", type: "grid" }] };
    }),
  });
}

function seed(sim: Sim, table: Json, rows: Record<string, Json>[]) {
  for (const fields of rows) {
    sim.clock += 600_000;
    sim.put("records", { id: sim.id("rec", 14, ""), table: table.id, createdTime: new Date(sim.clock).toISOString(), fields });
  }
}

export const airtable: Vendor = {
  name: "airtable",
  title: "Airtable",
  defaultPort: 4016,
  connect: (url) => `new Airtable({ apiKey: "pat_understudy", endpointUrl: "${url}" })`,
  parseBody(raw) {
    return raw ? JSON.parse(raw) : {};
  },
  async handle(req, sim) {
    const auth = String(req.headers.authorization ?? "");
    if (!auth) return { status: 401, body: { error: { type: "AUTHENTICATION_REQUIRED", message: "Authentication required" } } };
    if (!/^Bearer (pat|key)\w+/.test(auth)) return { status: 401, body: { error: { type: "AUTHENTICATION_REQUIRED", message: "Invalid authentication token" } } };
    return (await dispatch(routes, req.method, req.path, { req, sim, b: req.body ?? {}, q: decodeForm(req.query) })) ?? err(404, "NOT_FOUND");
  },
  pageParam: { name: "pageSize", default: 100 },
  rateLimit: { requests: 5, perMs: 1000, status: 429, note: "Airtable's limit, 5 requests per second per base" },
  rejected(status) {
    if (status === 401) return { status: 401, body: { error: { type: "AUTHENTICATION_REQUIRED", message: "Invalid authentication token" } } };
    if (status === 429) return { status: 429, body: { errors: [{ error: "RATE_LIMIT_REACHED", message: "Rate limit exceeded. Please try again later" }] } };
    return { status, body: { error: { type: status >= 500 ? "SERVER_ERROR" : "INVALID_REQUEST_UNKNOWN", message: "Try again. If the problem persists, contact support." } } };
  },
  scenarios: {
    empty: {
      description: "One base with an empty Tasks table (Name, Done, Due).",
      load(sim) {
        makeBase(sim, "appUnderstudyTasks", "Tasks", [
          {
            name: "Tasks",
            fields: [
              ["Name", "singleLineText"],
              ["Done", "checkbox"],
              ["Due", "date"],
            ],
          },
        ]);
      },
    },
    crm: {
      description: "Harbor CRM: a Leads table with 6 leads across stages, deal values, follow-up dates, a hot flag and tags.",
      load(sim) {
        const base = makeBase(sim, "appHarborCRM01", "Harbor CRM", [
          {
            name: "Leads",
            fields: [
              ["Name", "singleLineText"],
              ["Company", "singleLineText"],
              ["Email", "email"],
              ["Stage", "singleSelect", ["New", "Contacted", "Qualified", "Won", "Lost"]],
              ["Value", "number"],
              ["Next follow-up", "date"],
              ["Hot", "checkbox"],
              ["Tags", "multipleSelects", ["enterprise", "startup", "referral"]],
              ["Notes", "multilineText"],
            ],
          },
        ]);
        seed(sim, base.tables[0], [
          { Name: "Priya Shah", Company: "Northwind", Email: "priya@northwind.example", Stage: "Qualified", Value: 48000, "Next follow-up": "2026-01-03", Hot: true, Tags: ["enterprise"] },
          { Name: "Tom Becker", Company: "Lumen Labs", Email: "tom@lumen.example", Stage: "New", Value: 6000, "Next follow-up": "2026-01-08", Hot: false, Tags: ["startup"] },
          { Name: "Ana Ruiz", Company: "Copperleaf", Email: "ana@copperleaf.example", Stage: "Contacted", Value: 12500, "Next follow-up": "2025-12-28", Hot: false, Tags: ["referral", "startup"], Notes: "Asked for a security review." },
          { Name: "Kenji Mori", Company: "Atlas Freight", Email: "kenji@atlas.example", Stage: "Won", Value: 30000, Hot: false, Tags: ["enterprise"] },
          { Name: "Lena Vogt", Company: "Brightside", Email: "lena@brightside.example", Stage: "Lost", Value: 9000, Hot: false },
          { Name: "Omar Haddad", Company: "Quarry Co", Email: "omar@quarry.example", Stage: "Qualified", Value: 22000, "Next follow-up": "2026-01-02", Hot: true },
        ]);
      },
    },
  },
};
