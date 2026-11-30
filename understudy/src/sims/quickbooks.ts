// A local, stateful stand-in for the QuickBooks Online Accounting API (v3), written from Intuit's
// public reference: customers, items, accounts, invoices and payments, the QBO query language
// (AND only, LIKE, IN, ORDERBY, STARTPOSITION, MAXRESULTS, COUNT), SyncToken optimistic locking,
// sparse updates, void and delete, and invoice balances that payments draw down.
// Point node-quickbooks at it by setting QuickBooks.V3_ENDPOINT_BASE_URL = "<base>/v3/company/".
import { createHmac } from "node:crypto";
import type { Json, Req, Res, Sim, Vendor } from "../core/sim.ts";

/** Verifier token for `--forward quickbooks=URL` deliveries (intuit-signature, as Intuit signs webhooks). */
export const QUICKBOOKS_VERIFIER_TOKEN = "understudy-quickbooks-verifier";
export const REALM = "9341453050298546";

type Obj = Record<string, Json>;

const ENTITIES = ["Customer", "Item", "Account", "Invoice", "Payment"] as const;
type Entity = (typeof ENTITIES)[number];
const NAME_LISTS: Entity[] = ["Customer", "Item", "Account"];
const DAY = 864e5;
const ID_BASE: Record<Entity, number> = { Customer: 0, Item: 20, Account: 90, Invoice: 100, Payment: 200 };

/** QBO timestamps are in the company's zone; Harbor Coffee is on Pacific time (UTC-8 here). */
const now = (sim: Sim) => `${new Date(sim.clock - 8 * 3_600_000).toISOString().slice(0, 19)}-08:00`;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const money = (n: number) => Math.round(n * 100) / 100;

function fault(sim: Sim, status: number, type: string, code: string, message: string, detail: string, element?: string): Res {
  return { status, body: { Fault: { Error: [{ Message: message, Detail: detail, code, ...(element ? { element } : {}) }], type }, time: now(sim) } };
}
const missing = (sim: Sim, field: string) => fault(sim, 400, "ValidationFault", "2020", "Required param missing, need to supply the required value for the API", `Required parameter ${field} is missing in the request`, field);
const business = (sim: Sim, detail: string, code = "6000") => fault(sim, 400, "ValidationFault", code, "A business validation error has occurred while processing your request", `Business Validation Error: ${detail}`);
const notFound = (sim: Sim, entity: string, id: string) => fault(sim, 400, "ValidationFault", "610", "Object Not Found", `Object Not Found : Something you're trying to use has been made inactive or doesn't exist. ${entity} Id=${id}`);
const duplicate = (sim: Sim, what: string) => fault(sim, 400, "ValidationFault", "6240", "Duplicate Name Exists Error", `The name supplied already exists. : Another ${what} is already using this name. Please use a different name.`);
const stale = (sim: Sim) => fault(sim, 400, "ValidationFault", "5010", "Stale Object Error", "Stale Object Error : You and another user were working on this at the same time. They finished before you did, so your work was not saved.");
const unsupported = (sim: Sim, detail: string) => fault(sim, 400, "ValidationFault", "2010", "Request has invalid or unsupported property", detail);

// ---------- store ----------

const rows = (sim: Sim, e: Entity) => Object.values(sim.table(e));
const get = (sim: Sim, e: Entity, id: Json) => (id == null ? undefined : sim.get(e, String(id)));
const refOf = (v: Json) => (v && typeof v === "object" ? String(v.value ?? "") : v == null ? "" : String(v));
const newId = (sim: Sim, e: Entity) => String(sim.next(`qbo:id:${e}`) + ID_BASE[e]);

function stamp(sim: Sim, row: Obj, creating: boolean) {
  const t = now(sim);
  row.MetaData = creating ? { CreateTime: t, LastUpdatedTime: t } : { ...row.MetaData, LastUpdatedTime: t };
  row.SyncToken = creating ? "0" : String(Number(row.SyncToken) + 1);
  row.domain = "QBO";
  row.sparse = false;
}

function insert(sim: Sim, e: Entity, row: Obj, id = newId(sim, e)) {
  row.Id = id;
  stamp(sim, row, true);
  // QBO records carry `Id`, not `id`, so they are stored by Id directly rather than through sim.put.
  sim.table(e)[row.Id] = row;
  return row;
}

function event(sim: Sim, e: Entity, id: string, operation: string) {
  const payload = { eventNotifications: [{ realmId: REALM, dataChangeEvent: { entities: [{ name: e, id, operation, lastUpdated: now(sim) }] } }] };
  sim.emit(`${e}.${operation}`, payload, sim.forwards.map((url) => ({ url, headers: (raw: string) => ({ "intuit-signature": createHmac("sha256", QUICKBOOKS_VERIFIER_TOKEN).update(raw).digest("base64") }) })));
}

function customerBalance(sim: Sim, id: string) {
  const open = rows(sim, "Invoice").filter((i) => refOf(i.CustomerRef) === id).reduce((s, i) => s + i.Balance, 0);
  const credit = rows(sim, "Payment").filter((p) => refOf(p.CustomerRef) === id).reduce((s, p) => s + (p.UnappliedAmt ?? 0), 0);
  return money(open - credit);
}

function view(sim: Sim, e: Entity, row: Obj): Obj {
  if (e !== "Customer") return row;
  const balance = customerBalance(sim, row.Id);
  return { ...row, Balance: balance, BalanceWithJobs: balance };
}

const ok = (sim: Sim, e: Entity, row: Obj): Res => ({ status: 200, body: { [e]: view(sim, e, row), time: now(sim) } });
const pick = (b: Obj, keys: string[]) => Object.fromEntries(keys.filter((k) => b[k] !== undefined).map((k) => [k, b[k]]));

function nameTaken(sim: Sim, e: Entity, name: string, self?: string) {
  const field = e === "Customer" ? "DisplayName" : "Name";
  return rows(sim, e).some((r) => r.Id !== self && String(r[field]).toLowerCase() === name.toLowerCase());
}

// ---------- invoices and payments ----------

function buildInvoiceLines(sim: Sim, lines: Json): { lines: Obj[]; total: number } | Res {
  if (!Array.isArray(lines) || !lines.length) return missing(sim, "Line");
  const out: Obj[] = [];
  let total = 0;
  for (const l of lines) {
    if (l.DetailType === "SubTotalLineDetail") continue;
    if (l.DetailType !== "SalesItemLineDetail") return unsupported(sim, `Property Name:DetailType specified is unsupported or invalid: ${l.DetailType}`);
    const d = l.SalesItemLineDetail ?? {};
    const item = get(sim, "Item", refOf(d.ItemRef));
    if (!item) return notFound(sim, "Item", refOf(d.ItemRef));
    if (item.Active === false) return business(sim, `Item "${item.Name}" is inactive.`, "6190");
    const qty = d.Qty ?? 1;
    const price = d.UnitPrice ?? item.UnitPrice ?? 0;
    const amount = l.Amount ?? money(qty * price);
    // QBO rejects a line whose Amount disagrees with UnitPrice * Qty.
    if (Math.abs(amount - qty * price) > 0.005) return business(sim, `Amount is not equal to UnitPrice * Qty. Supplied value:${amount}`, "6070");
    total += amount;
    out.push({ Id: String(out.length + 1), LineNum: out.length + 1, Description: l.Description ?? item.Description ?? item.Name, Amount: money(amount), DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: item.Id, name: item.Name }, UnitPrice: price, Qty: qty, ItemAccountRef: item.IncomeAccountRef, TaxCodeRef: { value: "NON" } } });
  }
  out.push({ Amount: money(total), DetailType: "SubTotalLineDetail", SubTotalLineDetail: {} });
  return { lines: out, total: money(total) };
}

/** Validates and applies a payment's LinkedTxn lines to open invoices. Nothing changes on error. */
function applyPayment(sim: Sim, p: Obj, lines: Json): Res | undefined {
  const applied: { inv: Obj; amount: number }[] = [];
  for (const l of Array.isArray(lines) ? lines : []) {
    for (const t of l.LinkedTxn ?? []) {
      if (t.TxnType !== "Invoice") continue;
      const inv = get(sim, "Invoice", t.TxnId);
      if (!inv) return notFound(sim, "Invoice", t.TxnId);
      if (refOf(inv.CustomerRef) !== refOf(p.CustomerRef)) return business(sim, `Invoice ${inv.DocNumber} belongs to a different customer.`);
      if (l.Amount > inv.Balance + 0.005) return business(sim, `The payment amount for invoice ${inv.DocNumber} (${l.Amount}) is more than its open balance (${inv.Balance}).`);
      applied.push({ inv, amount: l.Amount });
    }
  }
  const sum = applied.reduce((s, a) => s + a.amount, 0);
  if (sum > p.TotalAmt + 0.005) return business(sim, "The amount applied to invoices is more than the payment total.");
  for (const a of applied) {
    a.inv.Balance = money(a.inv.Balance - a.amount);
    a.inv.LinkedTxn = [...a.inv.LinkedTxn, { TxnId: p.Id, TxnType: "Payment" }];
    stamp(sim, a.inv, false);
  }
  p.Line = applied.map((a) => ({ Amount: a.amount, LinkedTxn: [{ TxnId: a.inv.Id, TxnType: "Invoice" }] }));
  p.UnappliedAmt = money(p.TotalAmt - sum);
  return undefined;
}

// ---------- create, update, delete ----------

function create(sim: Sim, e: Entity, b: Obj): Res {
  switch (e) {
    case "Customer": {
      const name = b.DisplayName ?? [b.GivenName, b.FamilyName].filter(Boolean).join(" ");
      if (!name) return missing(sim, "DisplayName");
      if (nameTaken(sim, e, name)) return duplicate(sim, "customer, vendor or employee");
      const row = insert(sim, e, { ...pick(b, ["GivenName", "FamilyName", "CompanyName", "PrimaryEmailAddr", "PrimaryPhone", "BillAddr", "Notes"]), DisplayName: name, PrintOnCheckName: name, FullyQualifiedName: name, Active: b.Active ?? true, Taxable: false, Job: false, BillWithParent: false, CurrencyRef: { value: "USD", name: "United States Dollar" }, PreferredDeliveryMethod: "Print" });
      event(sim, e, row.Id, "Create");
      return ok(sim, e, row);
    }
    case "Item": {
      if (!b.Name) return missing(sim, "Name");
      if (nameTaken(sim, e, b.Name)) return duplicate(sim, "product or service");
      const type = b.Type ?? "Service";
      if (!["Service", "Inventory", "NonInventory"].includes(type)) return unsupported(sim, `Property Name:Type specified is unsupported or invalid: ${type}`);
      if (!b.IncomeAccountRef) return missing(sim, "IncomeAccountRef");
      const income = get(sim, "Account", refOf(b.IncomeAccountRef));
      if (!income) return notFound(sim, "Account", refOf(b.IncomeAccountRef));
      if (type === "Inventory" && b.QtyOnHand === undefined) return missing(sim, "QtyOnHand");
      if (type === "Inventory" && !b.InvStartDate) return missing(sim, "InvStartDate");
      const row = insert(sim, e, { Name: b.Name, FullyQualifiedName: b.Name, Description: b.Description, Type: type, UnitPrice: b.UnitPrice ?? 0, Active: true, Taxable: false, TrackQtyOnHand: type === "Inventory", ...(type === "Inventory" ? { QtyOnHand: b.QtyOnHand, InvStartDate: b.InvStartDate } : {}), IncomeAccountRef: { value: income.Id, name: income.Name } });
      event(sim, e, row.Id, "Create");
      return ok(sim, e, row);
    }
    case "Account": {
      if (!b.Name) return missing(sim, "Name");
      if (nameTaken(sim, e, b.Name)) return duplicate(sim, "account");
      if (!b.AccountType) return missing(sim, "AccountType");
      return ok(sim, e, insert(sim, e, { Name: b.Name, FullyQualifiedName: b.Name, AccountType: b.AccountType, Classification: b.AccountType === "Income" ? "Revenue" : "Asset", Active: true, CurrentBalance: 0, CurrencyRef: { value: "USD" } }));
    }
    case "Invoice": {
      if (!b.CustomerRef) return missing(sim, "CustomerRef");
      const cust = get(sim, "Customer", refOf(b.CustomerRef));
      if (!cust) return notFound(sim, "Customer", refOf(b.CustomerRef));
      if (cust.Active === false) return business(sim, `Customer "${cust.DisplayName}" is inactive.`, "6190");
      const built = buildInvoiceLines(sim, b.Line);
      if ("status" in built) return built;
      const txn = b.TxnDate ? Date.parse(b.TxnDate) : sim.clock;
      if (Number.isNaN(txn)) return fault(sim, 400, "ValidationFault", "2070", "Invalid Date", `Invalid date ${b.TxnDate}`, "TxnDate");
      const doc = b.DocNumber ?? String(1000 + sim.next("qbo:doc"));
      const clash = rows(sim, "Invoice").find((i) => i.DocNumber === doc);
      if (clash) return fault(sim, 400, "ValidationFault", "6140", "Duplicate Document Number Error", `Duplicate Document Number Error : You must specify a different number. This number has already been used. DocNumber=${doc} is assigned to TxnType=Invoice with TxnId=${clash.Id}`);
      for (const l of built.lines) {
        const item = l.SalesItemLineDetail && get(sim, "Item", l.SalesItemLineDetail.ItemRef.value);
        if (item?.TrackQtyOnHand) item.QtyOnHand -= l.SalesItemLineDetail.Qty;
      }
      const inv = insert(sim, e, { DocNumber: doc, TxnDate: date(txn), DueDate: b.DueDate ?? date(txn + 30 * DAY), SalesTermRef: { value: "3", name: "Net 30" }, CustomerRef: { value: cust.Id, name: cust.DisplayName }, BillEmail: b.BillEmail ?? cust.PrimaryEmailAddr, Line: built.lines, TotalAmt: built.total, Balance: built.total, CustomerMemo: b.CustomerMemo, PrivateNote: b.PrivateNote, EmailStatus: "NotSet", PrintStatus: "NeedToPrint", CurrencyRef: { value: "USD", name: "United States Dollar" }, LinkedTxn: [] });
      event(sim, e, inv.Id, "Create");
      return ok(sim, e, inv);
    }
    case "Payment": {
      if (!b.CustomerRef) return missing(sim, "CustomerRef");
      const cust = get(sim, "Customer", refOf(b.CustomerRef));
      if (!cust) return notFound(sim, "Customer", refOf(b.CustomerRef));
      if (b.TotalAmt === undefined) return missing(sim, "TotalAmt");
      if (!(b.TotalAmt >= 0)) return business(sim, "TotalAmt must be zero or more.");
      const p: Obj = { Id: newId(sim, e), TotalAmt: money(b.TotalAmt), CustomerRef: { value: cust.Id, name: cust.DisplayName }, TxnDate: b.TxnDate ?? date(sim.clock), PaymentRefNum: b.PaymentRefNum, DepositToAccountRef: { value: "4", name: "Undeposited Funds" }, ProcessPayment: false, CurrencyRef: { value: "USD", name: "United States Dollar" } };
      const bad = applyPayment(sim, p, b.Line);
      if (bad) return bad;
      insert(sim, e, p, p.Id);
      event(sim, e, p.Id, "Create");
      return ok(sim, e, p);
    }
  }
}

const READ_ONLY = new Set(["Id", "SyncToken", "MetaData", "domain", "sparse", "Balance", "BalanceWithJobs", "TotalAmt", "LinkedTxn", "UnappliedAmt", "Line"]);
const KEPT_ON_FULL_UPDATE = new Set(["CustomerRef", "DocNumber", "TxnDate", "IncomeAccountRef", "Type", "DisplayName", "Name", "FullyQualifiedName", "Active"]);

function update(sim: Sim, e: Entity, b: Obj): Res {
  const row = get(sim, e, b.Id);
  if (!row) return notFound(sim, e, String(b.Id));
  if (String(b.SyncToken) !== row.SyncToken) return stale(sim);
  if (row.voided) return business(sim, "This transaction has been voided and can't be changed.");
  const name = e === "Customer" ? b.DisplayName : b.Name;
  if (name && nameTaken(sim, e, name, row.Id)) return duplicate(sim, e === "Customer" ? "customer, vendor or employee" : "record");
  if (e === "Customer" && b.Active === false && customerBalance(sim, row.Id) > 0) return business(sim, "You can't make a customer with an open balance inactive.", "6540");
  if (e === "Invoice" && b.Line) {
    if (row.LinkedTxn.length) return business(sim, "You can't change the lines of an invoice that has payments applied.");
    const built = buildInvoiceLines(sim, b.Line);
    if ("status" in built) return built;
    row.Line = built.lines;
    row.TotalAmt = built.total;
    row.Balance = built.total;
  }
  // A full (sparse: false) update clears writable fields the request leaves out.
  if (b.sparse === false) for (const k of Object.keys(row)) if (!READ_ONLY.has(k) && !KEPT_ON_FULL_UPDATE.has(k) && !(k in b)) delete row[k];
  for (const [k, v] of Object.entries(b)) if (!READ_ONLY.has(k)) row[k] = v;
  if (e === "Customer" && b.DisplayName) row.FullyQualifiedName = row.PrintOnCheckName = b.DisplayName;
  stamp(sim, row, false);
  event(sim, e, row.Id, "Update");
  return ok(sim, e, row);
}

function remove(sim: Sim, e: Entity, b: Obj, voiding: boolean): Res {
  const op = voiding ? "Void" : "Delete";
  if (NAME_LISTS.includes(e)) return unsupported(sim, `Operation ${op} is not supported for ${e}. Make it inactive with a sparse update of Active=false.`);
  if (voiding && e !== "Invoice") return unsupported(sim, `Operation Void is not supported for ${e}.`);
  const row = get(sim, e, b.Id);
  if (!row) return notFound(sim, e, String(b.Id));
  if (String(b.SyncToken) !== row.SyncToken) return stale(sim);
  if (e === "Invoice" && row.LinkedTxn.length) return business(sim, "You can't delete or void a transaction that has payments applied. Delete the payment first.", "6480");
  if (voiding) {
    row.voided = true;
    row.Line = row.Line.map((l: Obj) => ({ ...l, Amount: 0 }));
    row.TotalAmt = 0;
    row.Balance = 0;
    row.PrivateNote = `Voided${row.PrivateNote ? ` - ${row.PrivateNote}` : ""}`;
    stamp(sim, row, false);
    event(sim, e, row.Id, "Void");
    return ok(sim, e, row);
  }
  if (e === "Payment") {
    // Deleting a payment reopens the invoices it paid.
    for (const l of row.Line)
      for (const t of l.LinkedTxn) {
        const inv = get(sim, "Invoice", t.TxnId);
        if (!inv) continue;
        inv.Balance = money(inv.Balance + l.Amount);
        inv.LinkedTxn = inv.LinkedTxn.filter((x: Obj) => x.TxnId !== row.Id);
        stamp(sim, inv, false);
      }
  }
  delete sim.table(e)[row.Id];
  event(sim, e, row.Id, "Delete");
  return { status: 200, body: { [e]: { Id: row.Id, status: "Deleted", domain: "QBO" }, time: now(sim) } };
}

// ---------- query language ----------

type Cond = { field: string; op: string; value: Json };
type Parsed = { entity: Entity; count: boolean; conds: Cond[]; order?: [string, number]; start: number; max: number };

const OUTSIDE_QUOTES = "(?=(?:[^']*'[^']*')*[^']*$)";

/** SELECT * | COUNT(*) FROM Entity [WHERE a = 'x' AND b IN ('y','z')] [ORDERBY f [ASC|DESC]] [STARTPOSITION n] [MAXRESULTS n]. */
function parseQuery(sim: Sim, q: string): Parsed | Res {
  const bad = (detail: string) => fault(sim, 400, "ValidationFault", "4000", "Error parsing query", `QueryParserError: ${detail}`);
  const m = /^\s*select\s+(\*|count\(\s*\*\s*\))\s+from\s+(\w+)(.*)$/is.exec(q);
  if (!m) return bad(`Encountered "${q.trim().split(/\s+/).slice(0, 2).join(" ")}" at line 1. Was expecting: "select" ...`);
  const entity = ENTITIES.find((x) => x.toLowerCase() === m[2].toLowerCase());
  if (!entity) return bad(`Invalid entity name ${m[2]}`);
  let rest = m[3];
  const tail = (re: RegExp) => {
    const t = re.exec(rest);
    if (t) rest = rest.slice(0, t.index);
    return t;
  };
  const max = tail(/\s+maxresults\s+(\d+)\s*$/i);
  const start = tail(/\s+startposition\s+(\d+)\s*$/i);
  const order = tail(/\s+orderby\s+([\w.]+)(?:\s+(asc|desc))?\s*$/i);
  const where = /^\s+where\s+(.+)$/is.exec(rest);
  if (!where && rest.trim()) return bad(`Encountered "${rest.trim().split(/\s+/)[0]}" at line 1.`);
  const conds: Cond[] = [];
  const lit = (s: string): Json => {
    const t = s.trim();
    if (/^'.*'$/s.test(t)) return t.slice(1, -1).replace(/\\'/g, "'");
    if (/^(true|false)$/i.test(t)) return t.toLowerCase() === "true";
    if (t !== "" && !Number.isNaN(Number(t))) return Number(t);
    throw new Error(t);
  };
  for (const part of where ? where[1].split(new RegExp(`\\s+and\\s+${OUTSIDE_QUOTES}`, "i")) : []) {
    if (new RegExp(`\\s+or\\s+${OUTSIDE_QUOTES}`, "i").test(part)) return bad("OR is not supported in QBO queries. Use IN, or run separate queries.");
    const c = /^\s*([\w.]+)\s*(<=|>=|!=|=|<|>|\s+like\s+|\s+in\s+)\s*(.+?)\s*$/is.exec(part);
    if (!c) return bad(`Encountered "${part.trim()}" at line 1.`);
    const op = c[2].trim().toUpperCase();
    try {
      const value = op === "IN" ? (/^\((.*)\)$/s.exec(c[3].trim())?.[1] ?? "").split(new RegExp(`,${OUTSIDE_QUOTES}`)).map(lit) : lit(c[3]);
      conds.push({ field: c[1], op, value });
    } catch (e) {
      return bad(`Encountered "${(e as Error).message}" at line 1. String values must be in single quotes.`);
    }
  }
  return { entity, count: /count/i.test(m[1]), conds, order: order ? [order[1], order[2]?.toLowerCase() === "desc" ? -1 : 1] : undefined, start: start ? Math.max(1, Number(start[1])) : 1, max: Math.min(max ? Number(max[1]) : 100, 1000) };
}

/** Case-insensitive dotted lookup; a reference ({ value, name }) compares by its value. */
function fieldOf(row: Obj, path: string): Json {
  let v: Json = row;
  for (const part of path.split(".")) {
    if (v == null || typeof v !== "object") return undefined;
    const key = Object.keys(v).find((k) => k.toLowerCase() === part.toLowerCase());
    v = key ? v[key] : undefined;
  }
  return v && typeof v === "object" && "value" in v ? v.value : v;
}

function matches(a: Json, c: Cond): boolean {
  const eq = (x: Json, y: Json) => (typeof x === "string" && typeof y === "string" ? x.toLowerCase() === y.toLowerCase() : String(x) === String(y));
  switch (c.op) {
    case "=":
      return eq(a, c.value);
    case "!=":
      return !eq(a, c.value);
    case "IN":
      return (c.value as Json[]).some((v) => eq(a, v));
    case "LIKE":
      return new RegExp(`^${String(c.value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*")}$`, "i").test(String(a ?? ""));
    default: {
      const [x, y] = typeof c.value === "number" ? [Number(a), c.value] : [String(a ?? ""), String(c.value)];
      return c.op === "<" ? x < y : c.op === ">" ? x > y : c.op === "<=" ? x <= y : x >= y;
    }
  }
}

function runQuery(sim: Sim, q: string): Res {
  const parsed = parseQuery(sim, q);
  if ("status" in parsed) return parsed;
  const { entity, conds } = parsed;
  // Name lists hide inactive records unless the query mentions Active, as QBO does.
  const asksActive = conds.some((c) => c.field.toLowerCase() === "active");
  let found = rows(sim, entity)
    .map((r) => view(sim, entity, r))
    .filter((r) => (NAME_LISTS.includes(entity) && !asksActive ? r.Active !== false : true) && conds.every((c) => matches(fieldOf(r, c.field), c)));
  if (parsed.count) return { status: 200, body: { QueryResponse: { totalCount: found.length }, time: now(sim) } };
  const [key, dir] = parsed.order ?? ["Id", 1];
  found = found.sort((a, b) => String(fieldOf(a, key) ?? "").localeCompare(String(fieldOf(b, key) ?? ""), undefined, { numeric: true }) * dir);
  const page = found.slice(parsed.start - 1, parsed.start - 1 + parsed.max);
  return { status: 200, body: { QueryResponse: page.length ? { [entity]: page, startPosition: parsed.start, maxResults: page.length } : {}, time: now(sim) } };
}

// ---------- HTTP ----------

function companyInfo(sim: Sim): Res {
  return { status: 200, body: { CompanyInfo: { Id: "1", SyncToken: "3", CompanyName: "Harbor Coffee LLC", LegalName: "Harbor Coffee LLC", CompanyAddr: { Line1: "185 Berry St", City: "San Francisco", CountrySubDivisionCode: "CA", PostalCode: "94107" }, Country: "US", Email: { Address: "owner@harbor.example" }, FiscalYearStartMonth: "January", SupportedLanguages: "en", domain: "QBO", sparse: false, MetaData: { CreateTime: "2025-06-01T09:00:00-07:00" } }, time: now(sim) } };
}

function route(req: Req, sim: Sim): Res {
  const m = /^\/v3\/company\/([^/]+)\/([a-z]+)(?:\/([^/]+))?$/i.exec(req.path);
  if (!m) return fault(sim, 404, "ValidationFault", "3000", "Not Found", `No API at ${req.path}`);
  if (m[1] !== REALM) return fault(sim, 403, "AuthorizationFault", "003100", "ApplicationAuthorizationFailed", `message=ApplicationAuthorizationFailed; errorCode=003100; statusCode=403; realmId ${m[1]} is not connected to this app`);
  const resource = m[2].toLowerCase();
  if (resource === "query") {
    const q = req.query.get("query") ?? (typeof req.body === "string" ? req.body : "");
    return q ? runQuery(sim, q) : missing(sim, "query");
  }
  if (resource === "companyinfo") return companyInfo(sim);
  const entity = ENTITIES.find((x) => x.toLowerCase() === resource);
  if (!entity) return unsupported(sim, `Unsupported entity: ${m[2]}`);
  if (req.method === "GET") {
    const row = get(sim, entity, m[3]);
    return row ? ok(sim, entity, row) : notFound(sim, entity, String(m[3]));
  }
  if (req.method !== "POST") return fault(sim, 405, "ValidationFault", "3000", "Method Not Allowed", `${req.method} is not supported; QBO takes GET and POST.`);
  const b: Obj = req.body && typeof req.body === "object" ? req.body : {};
  const op = req.query.get("operation");
  if (op === "delete") return remove(sim, entity, b, false);
  if (op === "void") return remove(sim, entity, b, true);
  return op === "update" || b.Id ? update(sim, entity, b) : create(sim, entity, b);
}

// ---------- scenarios ----------

function seed(sim: Sim) {
  const account = (Name: string, AccountType: string) => insert(sim, "Account", { Name, FullyQualifiedName: Name, AccountType, Classification: AccountType === "Income" ? "Revenue" : "Asset", Active: true, CurrentBalance: 0, CurrencyRef: { value: "USD" } });
  const sales = account("Sales of Product Income", "Income");
  const services = account("Services", "Income");
  account("Undeposited Funds", "Other Current Asset");
  account("Accounts Receivable (A/R)", "Accounts Receivable");
  const item = (Name: string, Type: string, UnitPrice: number, income: Obj, qty?: number) =>
    insert(sim, "Item", { Name, FullyQualifiedName: Name, Type, UnitPrice, Active: true, Taxable: false, TrackQtyOnHand: Type === "Inventory", ...(Type === "Inventory" ? { QtyOnHand: qty, InvStartDate: "2025-06-01" } : {}), IncomeAccountRef: { value: income.Id, name: income.Name } });
  const beans = item("House Blend 1kg (wholesale)", "Inventory", 38, sales, 60);
  const service = item("Espresso machine service", "Service", 150, services);
  const training = item("Barista training (hour)", "Service", 90, services);
  const customer = (b: Obj) => (create(sim, "Customer", b).body as Obj).Customer;
  const northwind = customer({ DisplayName: "Northwind Cafe", CompanyName: "Northwind Cafe", PrimaryEmailAddr: { Address: "ap@northwind.example" } });
  const lumen = customer({ DisplayName: "Lumen Bakery", CompanyName: "Lumen Bakery", PrimaryEmailAddr: { Address: "owner@lumen.example" } });
  customer({ DisplayName: "Old Pier Diner", Active: false });
  const line = (it: Obj, Qty: number) => ({ DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: it.Id }, Qty } });
  const start = sim.clock;
  // Issued 40 days ago on Net 30, so it is 10 days overdue at the scenario's start.
  sim.clock = start - 40 * DAY;
  create(sim, "Invoice", { CustomerRef: { value: northwind.Id }, Line: [line(beans, 10), line(service, 1)] });
  sim.clock = start - 10 * DAY;
  const paid = (create(sim, "Invoice", { CustomerRef: { value: lumen.Id }, Line: [line(training, 2)] }).body as Obj).Invoice;
  create(sim, "Payment", { CustomerRef: { value: lumen.Id }, TotalAmt: 180, Line: [{ Amount: 180, LinkedTxn: [{ TxnId: paid.Id, TxnType: "Invoice" }] }] });
  sim.clock = start;
}

export const quickbooks: Vendor = {
  name: "quickbooks",
  title: "QuickBooks Online",
  defaultPort: 4030,
  connect: (url) => `QuickBooks.V3_ENDPOINT_BASE_URL = "${url}/v3/company/"; new QuickBooks(clientId, clientSecret, accessToken, false, "${REALM}", true, false, 75, "2.0")`,
  parseBody(raw, type) {
    if (!raw) return {};
    return type.includes("json") ? JSON.parse(raw) : raw;
  },
  handle(req, sim) {
    if (!/^Bearer \S+/.test(String(req.headers.authorization ?? ""))) return quickbooks.rejected(401, sim);
    return route(req, sim);
  },
  pageParam: { name: "maxresults", default: 100 },
  rateLimit: { requests: 500, perMs: 60_000, status: 429, note: "Intuit's limit of 500 requests a minute per company" },
  rejected(status, sim) {
    if (status === 401) return { status, body: { Fault: { Error: [{ Message: "message=AuthenticationFailed; errorCode=003200; statusCode=401", Detail: "Token expired or invalid", code: "3200" }], type: "AUTHENTICATION" }, time: now(sim) } };
    if (status === 429) return { ...fault(sim, 429, "ValidationFault", "003001", "ThrottleExceeded", "message=ThrottleExceeded; errorCode=003001; statusCode=429"), headers: { "retry-after": "60" } };
    return fault(sim, status, "SystemFault", "10000", "An application error has occurred while processing your request", "System Failure Error: An unexpected error occurred while accessing or saving your data.");
  },
  scenarios: {
    empty: { description: "A QuickBooks company with nothing in it.", load() {} },
    books: {
      description: "Harbor Coffee's books: 4 accounts, 3 items (one tracked inventory), 3 customers (one inactive), a $530 invoice to Northwind Cafe now 10 days overdue, and a $180 invoice to Lumen Bakery paid in full.",
      load: seed,
    },
  },
};
