// A local, stateful stand-in for the Stripe API (v1, form-encoded), written from Stripe's public
// API reference. Point the official SDK at it with { host: "127.0.0.1", port, protocol: "http" }.
import { decodeForm } from "../core/form.ts";
import { dispatch, hmacHex, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";
import { checkoutPage, closedPage } from "./stripe-checkout.ts";

const API_VERSION = "2026-11-18.endive";
/** Signing secret for URLs given with `understudy run --forward stripe=URL`. */
export const FORWARD_SECRET = "whsec_understudy_local";

type C = { req: Req; sim: Sim; b: Json };

// ---------- responses ----------

const ok = (body: Json, status = 200): Res => ({ status, body });

function fail(status: number, type: string, message: string, extra: Json = {}): Res {
  return { status, body: { error: { type, message, ...extra } }, headers: { "stripe-should-retry": "false" } };
}

const invalid = (message: string, extra: Json = {}) => fail(400, "invalid_request_error", message, extra);
const missing = (param: string) => invalid(`Missing required param: ${param}.`, { code: "parameter_missing", param });

function noSuch(kind: string, id: string, param = "id") {
  return fail(404, "invalid_request_error", `No such ${kind}: '${id}'`, { code: "resource_missing", param });
}

// ---------- helpers ----------

const meta = (v: Json) => (v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== "")) : {});
const int = (v: Json) => (v === undefined || v === "" ? undefined : Number.isInteger(Number(v)) ? Number(v) : NaN);
const bool = (v: Json) => v === true || v === "true";

function mergeMeta(rec: Json, v: Json) {
  if (v === "") rec.metadata = {};
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (x === "") delete rec.metadata[k];
      else rec.metadata[k] = x;
    }
  }
}

/** Stripe refuses parameters it doesn't know; agents that invent parameters should see that. */
function unknownParam(b: Json, allowed: string[]): Res | undefined {
  for (const k of Object.keys(b)) {
    if (k === "expand" || k === "metadata" || allowed.includes(k)) continue;
    return invalid(`Received unknown parameter: ${k}`, { param: k });
  }
  return undefined;
}

function money(v: Json, param: string): number | Res {
  const n = int(v);
  if (n === undefined) return missing(param);
  if (Number.isNaN(n) || n < 0) return invalid(`Invalid integer: ${v}`, { param });
  return n;
}

function currencyOf(v: Json): string | Res {
  if (!v) return missing("currency");
  const c = String(v).toLowerCase();
  if (!/^[a-z]{3}$/.test(c)) return invalid(`Invalid currency: ${v}.`, { param: "currency" });
  return c;
}

const isRes = (v: Json): v is Res => v && typeof v === "object" && "status" in v && "body" in v && Object.keys(v).length <= 3;

function list(c: C, table: string, url: string, filter: (r: Json) => boolean = () => true): Res {
  const q = { ...decodeForm(c.req.query), ...c.b };
  const limit = int(q.limit) ?? 10;
  if (Number.isNaN(limit) || limit < 1 || limit > 100) return invalid("Invalid limit: must be an integer between 1 and 100.", { param: "limit" });
  let rows = Object.values(c.sim.table(table)).filter(filter).reverse();
  if (q.starting_after) {
    const i = rows.findIndex((r) => r.id === q.starting_after);
    if (i < 0) return noSuch(table.replace(/s$/, ""), q.starting_after, "starting_after");
    rows = rows.slice(i + 1);
  } else if (q.ending_before) {
    const i = rows.findIndex((r) => r.id === q.ending_before);
    if (i < 0) return noSuch(table.replace(/s$/, ""), q.ending_before, "ending_before");
    const page = rows.slice(Math.max(0, i - limit), i);
    return ok(expand(c, { object: "list", data: structuredClone(page.map(public_)), has_more: i - limit > 0, url }));
  }
  return ok(expand(c, { object: "list", data: structuredClone(rows.slice(0, limit).map(public_)), has_more: rows.length > limit, url }));
}

/** Search query language subset: `field:'value'` and `metadata['key']:'value'`, joined by AND. */
function search(c: C, table: string, url: string): Res {
  const q = decodeForm(c.req.query);
  if (!q.query) return missing("query");
  const clauses: [string[], string][] = [];
  for (const part of String(q.query).split(/\s+AND\s+/i)) {
    const m = /^\s*(metadata\[['"](.+?)['"]\]|[a-z_]+)\s*:\s*['"](.*)['"]\s*$/.exec(part);
    if (!m) return invalid(`We could not parse your search query: ${part.trim()}`, { param: "query" });
    clauses.push([m[2] ? ["metadata", m[2]] : [m[1]], m[3]]);
  }
  const rows = Object.values(c.sim.table(table))
    .reverse()
    .filter((r) => clauses.every(([path, v]) => String(path.reduce((o: Json, k) => o?.[k], r) ?? "") === v));
  const limit = Math.min(int(q.limit) ?? 10, 100);
  return ok({ object: "search_result", data: structuredClone(rows.slice(0, limit).map(public_)), has_more: rows.length > limit, next_page: null, url });
}

function expand(c: C, obj: Json): Json {
  const q = { ...decodeForm(c.req.query), ...c.b };
  const paths: string[] = Array.isArray(q.expand) ? q.expand : q.expand ? [q.expand] : [];
  for (const p of paths) expandPath(c.sim, obj, p.split("."));
  return obj;
}

function expandPath(sim: Sim, obj: Json, path: string[]) {
  if (!obj || typeof obj !== "object" || !path.length) return;
  const [head, ...rest] = path;
  if (head === "data" && Array.isArray(obj.data)) {
    for (const row of obj.data) expandPath(sim, row, rest);
    return;
  }
  if (typeof obj[head] === "string") {
    const found = sim.find(obj[head]);
    if (found) obj[head] = structuredClone(public_(found));
  }
  expandPath(sim, obj[head], rest);
}

/** Drop fields we keep for ourselves (prefixed with `_`). */
function public_(rec: Json): Json {
  if (!rec || typeof rec !== "object") return rec;
  return Object.fromEntries(Object.entries(rec).filter(([k]) => !k.startsWith("_")));
}

const out = (c: C, rec: Json, status = 200) => ok(expand(c, structuredClone(public_(rec))), status);

// ---------- events and webhooks ----------

function event(sim: Sim, type: string, object: Json, previous?: Json) {
  const id = sim.id("evt", 24);
  const endpoints = Object.values(sim.table("webhook_endpoints")).filter(
    (w) => w.status === "enabled" && (w.enabled_events.includes("*") || w.enabled_events.includes(type)),
  );
  const targets = [...endpoints.map((w) => ({ url: w.url, secret: w._secret })), ...sim.forwards.map((url) => ({ url, secret: FORWARD_SECRET }))];
  const ev = {
    id,
    object: "event",
    api_version: API_VERSION,
    created: sim.nowSec(),
    data: { object: structuredClone(public_(object)), ...(previous ? { previous_attributes: previous } : {}) },
    livemode: false,
    pending_webhooks: targets.length,
    request: { id: null, idempotency_key: null },
    type,
  };
  sim.put("events", ev);
  sim.emit(
    type,
    ev,
    targets.map((t) => ({
      url: t.url,
      // The signature uses the wall clock, not the simulated one: SDKs reject old timestamps.
      headers: (body: string) => {
        const ts = Math.floor(Date.now() / 1000);
        return { "stripe-signature": `t=${ts},v1=${hmacHex(t.secret, `${ts}.${body}`)}` };
      },
    })),
  );
}

// ---------- test cards ----------

const CARDS: Record<string, { brand: string; last4: string; decline?: string; code?: string; message?: string }> = {
  pm_card_visa: { brand: "visa", last4: "4242" },
  pm_card_mastercard: { brand: "mastercard", last4: "4444" },
  pm_card_amex: { brand: "amex", last4: "8431" },
  pm_card_visa_debit: { brand: "visa", last4: "5556" },
  pm_card_visa_chargeDeclined: { brand: "visa", last4: "0002", decline: "generic_decline", message: "Your card was declined." },
  pm_card_chargeDeclinedInsufficientFunds: { brand: "visa", last4: "9995", decline: "insufficient_funds", message: "Your card has insufficient funds." },
  pm_card_chargeDeclinedExpiredCard: { brand: "visa", last4: "0069", decline: "expired_card", code: "expired_card", message: "Your card has expired." },
  pm_card_chargeDeclinedIncorrectCvc: { brand: "visa", last4: "0127", decline: "incorrect_cvc", code: "incorrect_cvc", message: "Your card's security code is incorrect." },
};

/** A test token like pm_card_visa makes a new PaymentMethod each time it's used, as in Stripe. */
function paymentMethod(sim: Sim, ref: string): Json | undefined {
  const existing = sim.get("payment_methods", ref);
  if (existing) return existing;
  const card = CARDS[ref];
  if (!card) return undefined;
  return sim.put("payment_methods", {
    id: sim.id("pm", 24),
    object: "payment_method",
    type: "card",
    card: { brand: card.brand, last4: card.last4, exp_month: 12, exp_year: 2034, country: "US", funding: ref.includes("debit") ? "debit" : "credit" },
    billing_details: { address: null, email: null, name: null, phone: null },
    customer: null,
    created: sim.nowSec(),
    livemode: false,
    metadata: {},
    _test: ref,
  });
}

// ---------- money movement ----------

function charge(sim: Sim, pi: Json, pm: Json, capture: boolean) {
  const card = CARDS[pm._test] ?? { brand: pm.card.brand, last4: pm.card.last4 };
  const failed = !!card.decline;
  return sim.put("charges", {
    id: sim.id("ch", 24),
    object: "charge",
    amount: pi.amount,
    amount_captured: failed || !capture ? 0 : pi.amount,
    amount_refunded: 0,
    balance_transaction: failed ? null : sim.id("txn", 24),
    captured: !failed && capture,
    created: sim.nowSec(),
    currency: pi.currency,
    customer: pi.customer,
    description: pi.description,
    disputed: false,
    failure_code: failed ? (card.code ?? "card_declined") : null,
    failure_message: failed ? card.message : null,
    livemode: false,
    metadata: { ...pi.metadata },
    outcome: failed
      ? { network_status: "declined_by_network", reason: card.decline, risk_level: "normal", seller_message: "The bank did not return any further details with this decline.", type: "issuer_declined" }
      : { network_status: "approved_by_network", reason: null, risk_level: "normal", seller_message: "Payment complete.", type: "authorized" },
    paid: !failed,
    payment_intent: pi.id,
    payment_method: pm.id,
    payment_method_details: { type: "card", card: { brand: pm.card.brand, last4: pm.card.last4, exp_month: pm.card.exp_month, exp_year: pm.card.exp_year, country: "US" } },
    receipt_email: null,
    refunded: false,
    status: failed ? "failed" : "succeeded",
  });
}

/** Confirm a PaymentIntent with its payment method. Returns an error response on decline. */
function confirm(sim: Sim, pi: Json): Res | undefined {
  if (!["requires_payment_method", "requires_confirmation"].includes(pi.status)) {
    return invalid(`This PaymentIntent's status is ${pi.status}, so it can't be confirmed.`, { code: "payment_intent_unexpected_state", payment_intent: public_(pi) });
  }
  const pm = pi.payment_method && sim.get("payment_methods", pi.payment_method);
  if (!pm) {
    return invalid("You cannot confirm this PaymentIntent because it's missing a payment method.", { code: "payment_intent_unexpected_state", payment_intent: public_(pi) });
  }
  const manual = pi.capture_method === "manual";
  const ch = charge(sim, pi, pm, !manual);
  pi.latest_charge = ch.id;
  if (ch.status === "failed") {
    const card = CARDS[pm._test];
    const err = { type: "card_error", code: ch.failure_code, decline_code: card.decline, message: card.message, charge: ch.id, payment_method: public_(pm), doc_url: "https://docs.stripe.com/error-codes/card-declined" };
    pi.status = "requires_payment_method";
    pi.last_payment_error = err;
    pi.payment_method = null;
    event(sim, "charge.failed", ch);
    event(sim, "payment_intent.payment_failed", pi);
    return { status: 402, body: { error: { ...err, payment_intent: public_(pi) } }, headers: { "stripe-should-retry": "false" } };
  }
  pi.last_payment_error = null;
  if (manual) {
    pi.status = "requires_capture";
    pi.amount_capturable = pi.amount;
    event(sim, "charge.succeeded", ch);
    event(sim, "payment_intent.amount_capturable_updated", pi);
  } else {
    pi.status = "succeeded";
    pi.amount_received = pi.amount;
    event(sim, "charge.succeeded", ch);
    event(sim, "payment_intent.succeeded", pi);
  }
  return undefined;
}

function newPaymentIntent(sim: Sim, f: { amount: number; currency: string; customer: string | null; description?: string | null; metadata?: Json; capture_method?: string; payment_method?: string | null }) {
  const id = sim.id("pi", 24);
  return sim.put("payment_intents", {
    id,
    object: "payment_intent",
    amount: f.amount,
    amount_capturable: 0,
    amount_received: 0,
    canceled_at: null,
    cancellation_reason: null,
    capture_method: f.capture_method ?? "automatic_async",
    client_secret: `${id}_secret_${sim.id("s", 24, "").slice(1)}`,
    confirmation_method: "automatic",
    created: sim.nowSec(),
    currency: f.currency,
    customer: f.customer,
    description: f.description ?? null,
    last_payment_error: null,
    latest_charge: null,
    livemode: false,
    metadata: f.metadata ?? {},
    next_action: null,
    payment_method: f.payment_method ?? null,
    payment_method_types: ["card"],
    status: f.payment_method ? "requires_confirmation" : "requires_payment_method",
  });
}

// ---------- billing ----------

function addInterval(sec: number, interval: string, count: number) {
  const d = new Date(sec * 1000);
  if (interval === "day") d.setUTCDate(d.getUTCDate() + count);
  else if (interval === "week") d.setUTCDate(d.getUTCDate() + 7 * count);
  else if (interval === "month") d.setUTCMonth(d.getUTCMonth() + count);
  else d.setUTCFullYear(d.getUTCFullYear() + count);
  return Math.floor(d.getTime() / 1000);
}

function defaultPm(sim: Sim, sub: Json) {
  const id = sub.default_payment_method ?? sim.get("customers", sub.customer)?.invoice_settings?.default_payment_method;
  return id ? sim.get("payment_methods", id) : undefined;
}

/** Create and try to pay an invoice for the subscription's current period. */
function invoice(sim: Sim, sub: Json, reason: string, zero = false) {
  const items = sub.items.data;
  const start = items[0].current_period_start;
  const end = items[0].current_period_end;
  const lines = items.map((it: Json) => ({
    id: sim.id("il", 24),
    object: "line_item",
    amount: zero ? 0 : it.price.unit_amount * it.quantity,
    currency: it.price.currency,
    description: `${it.quantity} × ${sim.get("products", it.price.product)?.name ?? "item"}`,
    period: { start, end },
    pricing: { price_details: { price: it.price.id, product: it.price.product }, type: "price_details", unit_amount_decimal: String(it.price.unit_amount) },
    quantity: it.quantity,
  }));
  const total = lines.reduce((s: number, l: Json) => s + l.amount, 0);
  const n = sim.next("invoice_number");
  const inv = sim.put("invoices", {
    id: sim.id("in", 24),
    object: "invoice",
    amount_due: total,
    amount_paid: 0,
    amount_remaining: total,
    attempt_count: 0,
    attempted: false,
    billing_reason: reason,
    collection_method: "charge_automatically",
    created: sim.nowSec(),
    currency: sub.currency,
    customer: sub.customer,
    hosted_invoice_url: null,
    lines: { object: "list", data: lines, has_more: false, url: "" },
    livemode: false,
    metadata: {},
    number: `UNDR-${String(n).padStart(4, "0")}`,
    parent: { type: "subscription_details", subscription_details: { subscription: sub.id, metadata: {} } },
    period_end: end,
    period_start: start,
    status: "open",
    status_transitions: { finalized_at: sim.nowSec(), paid_at: null, voided_at: null },
    subtotal: total,
    total,
    _subscription: sub.id,
    _payment_intent: null,
  });
  inv.lines.url = `/v1/invoices/${inv.id}/lines`;
  sub.latest_invoice = inv.id;
  event(sim, "invoice.created", inv);
  event(sim, "invoice.finalized", inv);
  return payInvoice(sim, inv, sub);
}

function payInvoice(sim: Sim, inv: Json, sub: Json): boolean {
  if (inv.amount_due === 0) {
    markPaid(sim, inv);
    return true;
  }
  const pm = defaultPm(sim, sub);
  inv.attempt_count += 1;
  inv.attempted = true;
  if (!pm) {
    event(sim, "invoice.payment_failed", inv);
    return false;
  }
  const pi = newPaymentIntent(sim, { amount: inv.amount_due, currency: inv.currency, customer: inv.customer, description: `Invoice ${inv.number}`, payment_method: pm.id });
  inv._payment_intent = pi.id;
  confirm(sim, pi);
  if (pi.status !== "succeeded") {
    event(sim, "invoice.payment_failed", inv);
    return false;
  }
  markPaid(sim, inv);
  return true;
}

function markPaid(sim: Sim, inv: Json) {
  inv.status = "paid";
  inv.amount_paid = inv.amount_due;
  inv.amount_remaining = 0;
  inv.status_transitions.paid_at = sim.nowSec();
  event(sim, "invoice.paid", inv);
}

function setPeriod(sub: Json, start: number) {
  for (const it of sub.items.data) {
    it.current_period_start = start;
    it.current_period_end = addInterval(start, it.price.recurring.interval, it.price.recurring.interval_count);
  }
}

function endSubscription(sim: Sim, sub: Json) {
  sub.status = "canceled";
  sub.canceled_at ??= sim.nowSec();
  sub.ended_at = sim.nowSec();
  event(sim, "customer.subscription.deleted", sub);
}

const changed = (before: Json, after: Json) => Object.fromEntries(Object.keys(before).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).map((k) => [k, before[k]]));

// ---------- routes ----------

const CUSTOMER_FIELDS = ["email", "name", "description", "phone", "address", "shipping", "payment_method", "invoice_settings", "preferred_locales", "tax_exempt"];

const routes: Route<C>[] = [
  // Customers
  [
    "POST",
    "/v1/customers",
    (c) => {
      const bad = unknownParam(c.b, CUSTOMER_FIELDS);
      if (bad) return bad;
      let pm: Json;
      let dpm: Json;
      if (c.b.payment_method) {
        pm = paymentMethod(c.sim, c.b.payment_method);
        if (!pm) return noSuch("PaymentMethod", c.b.payment_method, "payment_method");
      }
      if (c.b.invoice_settings?.default_payment_method) {
        dpm = paymentMethod(c.sim, c.b.invoice_settings.default_payment_method);
        if (!dpm) return noSuch("PaymentMethod", c.b.invoice_settings.default_payment_method, "invoice_settings[default_payment_method]");
      }
      const cus = c.sim.put("customers", {
        id: c.sim.id("cus"),
        object: "customer",
        address: c.b.address ?? null,
        balance: 0,
        created: c.sim.nowSec(),
        currency: null,
        default_source: null,
        delinquent: false,
        description: c.b.description ?? null,
        email: c.b.email ?? null,
        invoice_prefix: c.sim.id("pfx", 8, "").slice(3).toUpperCase(),
        invoice_settings: { custom_fields: null, default_payment_method: dpm?.id ?? null, footer: null, rendering_options: null },
        livemode: false,
        metadata: meta(c.b.metadata),
        name: c.b.name ?? null,
        phone: c.b.phone ?? null,
        preferred_locales: c.b.preferred_locales ?? [],
        shipping: c.b.shipping ?? null,
        tax_exempt: c.b.tax_exempt ?? "none",
        test_clock: null,
      });
      if (pm) pm.customer = cus.id;
      if (dpm) dpm.customer = cus.id;
      event(c.sim, "customer.created", cus);
      return out(c, cus);
    },
  ],
  ["GET", "/v1/customers/search", (c) => search(c, "customers", "/v1/customers/search")],
  [
    "GET",
    "/v1/customers",
    (c) => {
      const q = decodeForm(c.req.query);
      return list(c, "customers", "/v1/customers", (r) => !q.email || r.email === q.email);
    },
  ],
  [
    "GET",
    "/v1/customers/:id",
    (c, p) => {
      const cus = c.sim.get("customers", p.id);
      if (!cus) return c.sim.get("deleted_customers", p.id) ? ok({ id: p.id, object: "customer", deleted: true }) : noSuch("customer", p.id);
      return out(c, cus);
    },
  ],
  [
    "POST",
    "/v1/customers/:id",
    (c, p) => {
      const cus = c.sim.get("customers", p.id);
      if (!cus) return noSuch("customer", p.id);
      const bad = unknownParam(c.b, CUSTOMER_FIELDS);
      if (bad) return bad;
      if (c.b.invoice_settings?.default_payment_method) {
        const pm = c.sim.get("payment_methods", c.b.invoice_settings.default_payment_method);
        if (!pm) return noSuch("PaymentMethod", c.b.invoice_settings.default_payment_method, "invoice_settings[default_payment_method]");
        if (pm.customer !== cus.id) return invalid("The payment method you provided is not attached to this customer.", { param: "invoice_settings[default_payment_method]" });
      }
      const before = structuredClone(cus);
      for (const k of ["email", "name", "description", "phone", "address", "shipping", "tax_exempt", "preferred_locales"]) if (k in c.b) cus[k] = c.b[k] === "" ? null : c.b[k];
      if ("metadata" in c.b) mergeMeta(cus, c.b.metadata);
      if (c.b.invoice_settings && "default_payment_method" in c.b.invoice_settings) cus.invoice_settings.default_payment_method = c.b.invoice_settings.default_payment_method || null;
      event(c.sim, "customer.updated", cus, changed(before, cus));
      return out(c, cus);
    },
  ],
  [
    "DELETE",
    "/v1/customers/:id",
    (c, p) => {
      const cus = c.sim.get("customers", p.id);
      if (!cus) return noSuch("customer", p.id);
      for (const sub of Object.values(c.sim.table("subscriptions"))) if (sub.customer === cus.id && sub.status !== "canceled") endSubscription(c.sim, sub);
      delete c.sim.table("customers")[cus.id];
      c.sim.put("deleted_customers", { id: cus.id, deleted_at: c.sim.nowSec() });
      event(c.sim, "customer.deleted", cus);
      return ok({ id: cus.id, object: "customer", deleted: true });
    },
  ],
  [
    "GET",
    "/v1/customers/:id/payment_methods",
    (c, p) => {
      if (!c.sim.get("customers", p.id)) return noSuch("customer", p.id);
      return list(c, "payment_methods", `/v1/customers/${p.id}/payment_methods`, (r) => r.customer === p.id);
    },
  ],

  // Payment methods
  [
    "GET",
    "/v1/payment_methods/:id",
    (c, p) => {
      const pm = c.sim.get("payment_methods", p.id) ?? (CARDS[p.id] ? paymentMethod(c.sim, p.id) : undefined);
      return pm ? out(c, pm) : noSuch("PaymentMethod", p.id);
    },
  ],
  [
    "GET",
    "/v1/payment_methods",
    (c) => {
      const q = decodeForm(c.req.query);
      return list(c, "payment_methods", "/v1/payment_methods", (r) => !q.customer || r.customer === q.customer);
    },
  ],
  [
    "POST",
    "/v1/payment_methods/:id/attach",
    (c, p) => {
      const bad = unknownParam(c.b, ["customer"]);
      if (bad) return bad;
      if (!c.b.customer) return missing("customer");
      if (!c.sim.get("customers", c.b.customer)) return noSuch("customer", c.b.customer, "customer");
      const pm = paymentMethod(c.sim, p.id);
      if (!pm) return noSuch("PaymentMethod", p.id);
      if (pm.customer && pm.customer !== c.b.customer) return invalid("The payment method you provided has already been attached to a customer.", { code: "payment_method_unexpected_state" });
      pm.customer = c.b.customer;
      event(c.sim, "payment_method.attached", pm);
      return out(c, pm);
    },
  ],
  [
    "POST",
    "/v1/payment_methods/:id/detach",
    (c, p) => {
      const pm = c.sim.get("payment_methods", p.id);
      if (!pm) return noSuch("PaymentMethod", p.id);
      if (!pm.customer) return invalid("The payment method you provided is not attached to a customer so detachment is impossible.", { code: "payment_method_unexpected_state" });
      const cus = c.sim.get("customers", pm.customer);
      if (cus?.invoice_settings.default_payment_method === pm.id) cus.invoice_settings.default_payment_method = null;
      pm.customer = null;
      event(c.sim, "payment_method.detached", pm);
      return out(c, pm);
    },
  ],

  // Payment intents
  [
    "POST",
    "/v1/payment_intents",
    (c) => {
      const bad = unknownParam(c.b, ["amount", "currency", "customer", "description", "payment_method", "confirm", "capture_method", "payment_method_types", "receipt_email", "setup_future_usage", "statement_descriptor", "automatic_payment_methods", "off_session", "return_url"]);
      if (bad) return bad;
      const amount = money(c.b.amount, "amount");
      if (isRes(amount)) return amount;
      const currency = currencyOf(c.b.currency);
      if (isRes(currency)) return currency;
      if (currency === "usd" && amount < 50) return invalid("Amount must be at least $0.50 usd", { code: "amount_too_small", param: "amount" });
      if (c.b.customer && !c.sim.get("customers", c.b.customer)) return noSuch("customer", c.b.customer, "customer");
      if (c.b.capture_method && !["automatic", "automatic_async", "manual"].includes(c.b.capture_method)) return invalid(`Invalid capture_method: ${c.b.capture_method}`, { param: "capture_method" });
      let pmId: string | null = null;
      if (c.b.payment_method) {
        const pm = paymentMethod(c.sim, c.b.payment_method);
        if (!pm) return noSuch("PaymentMethod", c.b.payment_method, "payment_method");
        if (pm.customer && pm.customer !== c.b.customer) return invalid("The provided PaymentMethod belongs to a different Customer.", { param: "payment_method" });
        pmId = pm.id;
      }
      const pi = newPaymentIntent(c.sim, { amount, currency, customer: c.b.customer ?? null, description: c.b.description, metadata: meta(c.b.metadata), capture_method: c.b.capture_method, payment_method: pmId });
      event(c.sim, "payment_intent.created", pi);
      if (bool(c.b.confirm)) {
        const err = confirm(c.sim, pi);
        if (err) return err;
      }
      return out(c, pi);
    },
  ],
  ["GET", "/v1/payment_intents/search", (c) => search(c, "payment_intents", "/v1/payment_intents/search")],
  [
    "GET",
    "/v1/payment_intents",
    (c) => {
      const q = decodeForm(c.req.query);
      return list(c, "payment_intents", "/v1/payment_intents", (r) => !q.customer || r.customer === q.customer);
    },
  ],
  [
    "GET",
    "/v1/payment_intents/:id",
    (c, p) => {
      const pi = c.sim.get("payment_intents", p.id);
      return pi ? out(c, pi) : noSuch("payment_intent", p.id, "intent");
    },
  ],
  [
    "POST",
    "/v1/payment_intents/:id",
    (c, p) => {
      const pi = c.sim.get("payment_intents", p.id);
      if (!pi) return noSuch("payment_intent", p.id, "intent");
      const bad = unknownParam(c.b, ["amount", "currency", "customer", "description", "payment_method", "receipt_email", "setup_future_usage", "statement_descriptor"]);
      if (bad) return bad;
      if (["succeeded", "canceled", "processing", "requires_capture"].includes(pi.status) && Object.keys(c.b).some((k) => !["metadata", "description", "expand"].includes(k))) {
        return invalid(`This PaymentIntent could not be updated because it has a status of ${pi.status}.`, { code: "payment_intent_unexpected_state" });
      }
      let amount: number | undefined;
      if ("amount" in c.b) {
        const a = money(c.b.amount, "amount");
        if (isRes(a)) return a;
        amount = a;
      }
      let pm: Json;
      if (c.b.payment_method) {
        pm = paymentMethod(c.sim, c.b.payment_method);
        if (!pm) return noSuch("PaymentMethod", c.b.payment_method, "payment_method");
      }
      if (amount !== undefined) pi.amount = amount;
      if ("description" in c.b) pi.description = c.b.description || null;
      if ("metadata" in c.b) mergeMeta(pi, c.b.metadata);
      if (pm) {
        pi.payment_method = pm.id;
        if (pi.status === "requires_payment_method") pi.status = "requires_confirmation";
      }
      return out(c, pi);
    },
  ],
  [
    "POST",
    "/v1/payment_intents/:id/confirm",
    (c, p) => {
      const pi = c.sim.get("payment_intents", p.id);
      if (!pi) return noSuch("payment_intent", p.id, "intent");
      const bad = unknownParam(c.b, ["payment_method", "return_url", "off_session", "receipt_email", "setup_future_usage", "capture_method"]);
      if (bad) return bad;
      if (c.b.payment_method) {
        const pm = paymentMethod(c.sim, c.b.payment_method);
        if (!pm) return noSuch("PaymentMethod", c.b.payment_method, "payment_method");
        if (["requires_payment_method", "requires_confirmation"].includes(pi.status)) pi.payment_method = pm.id;
      }
      return confirm(c.sim, pi) ?? out(c, pi);
    },
  ],
  [
    "POST",
    "/v1/payment_intents/:id/capture",
    (c, p) => {
      const pi = c.sim.get("payment_intents", p.id);
      if (!pi) return noSuch("payment_intent", p.id, "intent");
      if (pi.status !== "requires_capture") {
        return invalid(`This PaymentIntent could not be captured because it has a status of ${pi.status}. Only a PaymentIntent with one of the following statuses may be captured: requires_capture.`, { code: "payment_intent_unexpected_state", payment_intent: public_(pi) });
      }
      const amt = c.b.amount_to_capture === undefined ? pi.amount_capturable : int(c.b.amount_to_capture);
      if (amt === undefined || Number.isNaN(amt) || amt <= 0 || amt > pi.amount_capturable) {
        return invalid("The amount to capture must be a positive integer no greater than the amount capturable.", { code: "amount_too_large", param: "amount_to_capture" });
      }
      const ch = c.sim.get("charges", pi.latest_charge);
      ch.captured = true;
      ch.amount_captured = amt;
      pi.status = "succeeded";
      pi.amount_received = amt;
      pi.amount_capturable = 0;
      event(c.sim, "charge.captured", ch);
      event(c.sim, "payment_intent.succeeded", pi);
      return out(c, pi);
    },
  ],
  [
    "POST",
    "/v1/payment_intents/:id/cancel",
    (c, p) => {
      const pi = c.sim.get("payment_intents", p.id);
      if (!pi) return noSuch("payment_intent", p.id, "intent");
      if (["succeeded", "canceled"].includes(pi.status)) {
        return invalid(`You cannot cancel this PaymentIntent because it has a status of ${pi.status}. Only a PaymentIntent with one of the following statuses may be canceled: requires_payment_method, requires_capture, requires_confirmation, requires_action, processing.`, { code: "payment_intent_unexpected_state", payment_intent: public_(pi) });
      }
      if (c.b.cancellation_reason && !["duplicate", "fraudulent", "requested_by_customer", "abandoned"].includes(c.b.cancellation_reason)) return invalid(`Invalid cancellation_reason`, { param: "cancellation_reason" });
      if (pi.status === "requires_capture") {
        const ch = c.sim.get("charges", pi.latest_charge);
        ch.amount_refunded = ch.amount;
        ch.refunded = true;
      }
      pi.status = "canceled";
      pi.canceled_at = c.sim.nowSec();
      pi.cancellation_reason = c.b.cancellation_reason ?? null;
      pi.amount_capturable = 0;
      event(c.sim, "payment_intent.canceled", pi);
      return out(c, pi);
    },
  ],

  // Charges
  [
    "GET",
    "/v1/charges",
    (c) => {
      const q = decodeForm(c.req.query);
      return list(c, "charges", "/v1/charges", (r) => (!q.customer || r.customer === q.customer) && (!q.payment_intent || r.payment_intent === q.payment_intent));
    },
  ],
  [
    "GET",
    "/v1/charges/:id",
    (c, p) => {
      const ch = c.sim.get("charges", p.id);
      return ch ? out(c, ch) : noSuch("charge", p.id, "charge");
    },
  ],

  // Refunds
  [
    "POST",
    "/v1/refunds",
    (c) => {
      const bad = unknownParam(c.b, ["charge", "payment_intent", "amount", "reason", "instructions_email"]);
      if (bad) return bad;
      let ch: Json;
      if (c.b.charge) {
        ch = c.sim.get("charges", c.b.charge);
        if (!ch) return noSuch("charge", c.b.charge, "charge");
      } else if (c.b.payment_intent) {
        const pi = c.sim.get("payment_intents", c.b.payment_intent);
        if (!pi) return noSuch("payment_intent", c.b.payment_intent, "payment_intent");
        ch = pi.latest_charge && c.sim.get("charges", pi.latest_charge);
        if (!ch || ch.status !== "succeeded") return invalid("This PaymentIntent does not have a successful charge to refund.", { code: "charge_not_refundable", param: "payment_intent" });
      } else return invalid("One of the following params should be provided for this request: payment_intent or charge.", { code: "parameter_missing" });
      if (c.b.reason && !["duplicate", "fraudulent", "requested_by_customer"].includes(c.b.reason)) return invalid("Invalid reason: must be one of duplicate, fraudulent, or requested_by_customer", { param: "reason" });
      if (ch.status !== "succeeded" || !ch.captured) return invalid(`Charge ${ch.id} has not been captured and cannot be refunded.`, { code: "charge_not_refundable" });
      const left = ch.amount_captured - ch.amount_refunded;
      if (left <= 0) return invalid(`Charge ${ch.id} has already been refunded.`, { code: "charge_already_refunded" });
      const amount = c.b.amount === undefined ? left : int(c.b.amount);
      if (amount === undefined || Number.isNaN(amount) || amount <= 0) return invalid("Invalid positive integer", { param: "amount" });
      if (amount > left) {
        const f = (n: number) => `$${(n / 100).toFixed(2)}`;
        return invalid(`Refund amount (${f(amount)}) is greater than unrefunded amount on charge (${f(left)})`, { code: "amount_too_large", param: "amount" });
      }
      const re = c.sim.put("refunds", {
        id: c.sim.id("re", 24),
        object: "refund",
        amount,
        balance_transaction: c.sim.id("txn", 24),
        charge: ch.id,
        created: c.sim.nowSec(),
        currency: ch.currency,
        metadata: meta(c.b.metadata),
        payment_intent: ch.payment_intent,
        reason: c.b.reason ?? null,
        status: "succeeded",
      });
      const before = { amount_refunded: ch.amount_refunded, refunded: ch.refunded };
      ch.amount_refunded += amount;
      ch.refunded = ch.amount_refunded === ch.amount_captured;
      event(c.sim, "refund.created", re);
      event(c.sim, "charge.refunded", ch, before);
      return out(c, re);
    },
  ],
  [
    "GET",
    "/v1/refunds",
    (c) => {
      const q = decodeForm(c.req.query);
      return list(c, "refunds", "/v1/refunds", (r) => (!q.charge || r.charge === q.charge) && (!q.payment_intent || r.payment_intent === q.payment_intent));
    },
  ],
  [
    "GET",
    "/v1/refunds/:id",
    (c, p) => {
      const re = c.sim.get("refunds", p.id);
      return re ? out(c, re) : noSuch("refund", p.id);
    },
  ],

  // Products and prices
  [
    "POST",
    "/v1/products",
    (c) => {
      const bad = unknownParam(c.b, ["name", "description", "active", "images", "default_price_data", "url", "id", "statement_descriptor", "unit_label", "tax_code"]);
      if (bad) return bad;
      if (!c.b.name) return missing("name");
      if (c.b.id && c.sim.get("products", c.b.id)) return invalid("Product already exists.", { code: "resource_already_exists", param: "id" });
      if (c.b.default_price_data) {
        const cur = currencyOf(c.b.default_price_data.currency);
        if (isRes(cur)) return cur;
        const amt = money(c.b.default_price_data.unit_amount, "default_price_data[unit_amount]");
        if (isRes(amt)) return amt;
      }
      const prod = c.sim.put("products", {
        id: c.b.id ?? c.sim.id("prod"),
        object: "product",
        active: c.b.active === undefined ? true : bool(c.b.active),
        created: c.sim.nowSec(),
        default_price: null,
        description: c.b.description ?? null,
        images: c.b.images ?? [],
        livemode: false,
        metadata: meta(c.b.metadata),
        name: c.b.name,
        updated: c.sim.nowSec(),
        url: c.b.url ?? null,
      });
      event(c.sim, "product.created", prod);
      if (c.b.default_price_data) {
        const r = createPrice(c, { ...c.b.default_price_data, product: prod.id });
        if (isRes(r)) return r;
        prod.default_price = r.id;
      }
      return out(c, prod);
    },
  ],
  ["GET", "/v1/products/search", (c) => search(c, "products", "/v1/products/search")],
  [
    "GET",
    "/v1/products",
    (c) => {
      const q = decodeForm(c.req.query);
      return list(c, "products", "/v1/products", (r) => q.active === undefined || r.active === bool(q.active));
    },
  ],
  [
    "GET",
    "/v1/products/:id",
    (c, p) => {
      const prod = c.sim.get("products", p.id);
      return prod ? out(c, prod) : noSuch("product", p.id);
    },
  ],
  [
    "POST",
    "/v1/products/:id",
    (c, p) => {
      const prod = c.sim.get("products", p.id);
      if (!prod) return noSuch("product", p.id);
      const bad = unknownParam(c.b, ["name", "description", "active", "images", "default_price", "url"]);
      if (bad) return bad;
      if (c.b.default_price && !c.sim.get("prices", c.b.default_price)) return noSuch("price", c.b.default_price, "default_price");
      for (const k of ["name", "description", "url", "default_price"]) if (k in c.b) prod[k] = c.b[k] || null;
      if ("active" in c.b) prod.active = bool(c.b.active);
      if ("metadata" in c.b) mergeMeta(prod, c.b.metadata);
      prod.updated = c.sim.nowSec();
      event(c.sim, "product.updated", prod);
      return out(c, prod);
    },
  ],
  [
    "POST",
    "/v1/prices",
    (c) => {
      const bad = unknownParam(c.b, ["currency", "unit_amount", "product", "product_data", "recurring", "nickname", "lookup_key", "active", "tax_behavior", "billing_scheme"]);
      if (bad) return bad;
      const r = createPrice(c, c.b);
      return isRes(r) ? r : out(c, r);
    },
  ],
  [
    "GET",
    "/v1/prices",
    (c) => {
      const q = decodeForm(c.req.query);
      const keys: string[] | undefined = q.lookup_keys && (Array.isArray(q.lookup_keys) ? q.lookup_keys : [q.lookup_keys]);
      return list(c, "prices", "/v1/prices", (r) => (!q.product || r.product === q.product) && (q.active === undefined || r.active === bool(q.active)) && (!q.type || r.type === q.type) && (!keys || keys.includes(r.lookup_key)));
    },
  ],
  [
    "GET",
    "/v1/prices/:id",
    (c, p) => {
      const pr = c.sim.get("prices", p.id);
      return pr ? out(c, pr) : noSuch("price", p.id, "price");
    },
  ],

  // Subscriptions
  [
    "POST",
    "/v1/subscriptions",
    (c) => {
      const bad = unknownParam(c.b, ["customer", "items", "default_payment_method", "trial_period_days", "cancel_at_period_end", "payment_behavior", "collection_method", "description", "currency", "off_session", "proration_behavior"]);
      if (bad) return bad;
      if (!c.b.customer) return missing("customer");
      const cus = c.sim.get("customers", c.b.customer);
      if (!cus) return noSuch("customer", c.b.customer, "customer");
      const items: Json[] = Array.isArray(c.b.items) ? c.b.items : [];
      if (!items.length) return missing("items");
      const prices: Json[] = [];
      for (const [i, it] of items.entries()) {
        const price = it.price && c.sim.get("prices", it.price);
        if (!price) return it.price ? noSuch("price", it.price, `items[${i}][price]`) : missing(`items[${i}][price]`);
        if (!price.recurring) return invalid("The price specified is set to `type=one_time` but this field only accepts prices with `type=recurring`.", { param: `items[${i}][price]` });
        prices.push(price);
      }
      if (new Set(prices.map((p) => p.currency)).size > 1) return invalid("All prices on a subscription must have the same currency.", { param: "items" });
      let dpm: string | null = null;
      if (c.b.default_payment_method) {
        const pm = c.sim.get("payment_methods", c.b.default_payment_method);
        if (!pm) return noSuch("PaymentMethod", c.b.default_payment_method, "default_payment_method");
        if (pm.customer !== cus.id) return invalid("The payment method must be attached to the customer.", { param: "default_payment_method" });
        dpm = pm.id;
      }
      const trialDays = int(c.b.trial_period_days);
      if (Number.isNaN(trialDays)) return invalid(`Invalid integer: ${c.b.trial_period_days}`, { param: "trial_period_days" });
      const now = c.sim.nowSec();
      const sub = c.sim.put("subscriptions", {
        id: c.sim.id("sub", 24),
        object: "subscription",
        billing_cycle_anchor: now,
        cancel_at: null,
        cancel_at_period_end: bool(c.b.cancel_at_period_end),
        canceled_at: null,
        collection_method: "charge_automatically",
        created: now,
        currency: prices[0].currency,
        customer: cus.id,
        default_payment_method: dpm,
        description: c.b.description ?? null,
        ended_at: null,
        items: { object: "list", data: [] as Json[], has_more: false, url: "" },
        latest_invoice: null,
        livemode: false,
        metadata: meta(c.b.metadata),
        start_date: now,
        status: "incomplete",
        trial_end: null,
        trial_start: null,
      });
      sub.items.url = `/v1/subscription_items?subscription=${sub.id}`;
      sub.items.data = items.map((it, i) => ({
        id: c.sim.id("si"),
        object: "subscription_item",
        created: now,
        current_period_end: 0,
        current_period_start: 0,
        metadata: {},
        price: structuredClone(public_(prices[i])),
        quantity: int(it.quantity) ?? 1,
        subscription: sub.id,
      }));
      if (trialDays && trialDays > 0) {
        const end = now + trialDays * 86400;
        sub.trial_start = now;
        sub.trial_end = end;
        for (const it of sub.items.data) {
          it.current_period_start = now;
          it.current_period_end = end;
        }
        sub.status = "trialing";
        invoice(c.sim, sub, "subscription_create", true);
      } else {
        setPeriod(sub, now);
        const paid = invoice(c.sim, sub, "subscription_create");
        sub.status = paid ? "active" : "incomplete";
        if (!paid && c.b.payment_behavior === "error_if_incomplete") {
          delete c.sim.table("subscriptions")[sub.id];
          return fail(402, "card_error", "Your card was declined.", { code: "card_declined" });
        }
      }
      event(c.sim, "customer.subscription.created", sub);
      return out(c, sub);
    },
  ],
  [
    "GET",
    "/v1/subscriptions",
    (c) => {
      const q = decodeForm(c.req.query);
      return list(
        c,
        "subscriptions",
        "/v1/subscriptions",
        (r) => (!q.customer || r.customer === q.customer) && (q.status === "all" ? true : q.status ? r.status === q.status : r.status !== "canceled") && (!q.price || r.items.data.some((i: Json) => i.price.id === q.price)),
      );
    },
  ],
  [
    "GET",
    "/v1/subscriptions/:id",
    (c, p) => {
      const sub = c.sim.get("subscriptions", p.id);
      return sub ? out(c, sub) : noSuch("subscription", p.id);
    },
  ],
  [
    "POST",
    "/v1/subscriptions/:id",
    (c, p) => {
      const sub = c.sim.get("subscriptions", p.id);
      if (!sub) return noSuch("subscription", p.id);
      const bad = unknownParam(c.b, ["cancel_at_period_end", "default_payment_method", "description", "proration_behavior", "items"]);
      if (bad) return bad;
      if (sub.status === "canceled") return invalid("A canceled subscription can only update its cancellation_details and metadata.");
      if (c.b.default_payment_method && !c.sim.get("payment_methods", c.b.default_payment_method)) return noSuch("PaymentMethod", c.b.default_payment_method, "default_payment_method");
      const itemChanges: [Json, Json][] = [];
      if (Array.isArray(c.b.items)) {
        for (const [i, it] of c.b.items.entries()) {
          const item = sub.items.data.find((x: Json) => x.id === it.id);
          if (!item) return it.id ? noSuch("subscription item", it.id, `items[${i}][id]`) : missing(`items[${i}][id]`);
          const price = it.price ? c.sim.get("prices", it.price) : undefined;
          if (it.price && !price) return noSuch("price", it.price, `items[${i}][price]`);
          itemChanges.push([item, { price, quantity: it.quantity === undefined ? undefined : int(it.quantity) }]);
        }
      }
      const before = structuredClone(sub);
      if ("cancel_at_period_end" in c.b) {
        sub.cancel_at_period_end = bool(c.b.cancel_at_period_end);
        sub.cancel_at = sub.cancel_at_period_end ? sub.items.data[0].current_period_end : null;
        sub.canceled_at = sub.cancel_at_period_end ? c.sim.nowSec() : null;
      }
      if ("default_payment_method" in c.b) sub.default_payment_method = c.b.default_payment_method || null;
      if ("description" in c.b) sub.description = c.b.description || null;
      if ("metadata" in c.b) mergeMeta(sub, c.b.metadata);
      for (const [item, ch] of itemChanges) {
        if (ch.price) item.price = structuredClone(public_(ch.price));
        if (ch.quantity !== undefined) item.quantity = ch.quantity;
      }
      event(c.sim, "customer.subscription.updated", sub, changed(before, sub));
      return out(c, sub);
    },
  ],
  [
    "DELETE",
    "/v1/subscriptions/:id",
    (c, p) => {
      const sub = c.sim.get("subscriptions", p.id);
      if (!sub) return noSuch("subscription", p.id);
      if (sub.status === "canceled") return invalid(`This subscription has already been canceled.`, { code: "resource_missing" });
      endSubscription(c.sim, sub);
      return out(c, sub);
    },
  ],

  // Invoices
  [
    "GET",
    "/v1/invoices",
    (c) => {
      const q = decodeForm(c.req.query);
      return list(c, "invoices", "/v1/invoices", (r) => (!q.customer || r.customer === q.customer) && (!q.subscription || r._subscription === q.subscription) && (!q.status || r.status === q.status));
    },
  ],
  [
    "GET",
    "/v1/invoices/:id",
    (c, p) => {
      const inv = c.sim.get("invoices", p.id);
      return inv ? out(c, inv) : noSuch("invoice", p.id, "invoice");
    },
  ],
  [
    "POST",
    "/v1/invoices/:id/pay",
    (c, p) => {
      const inv = c.sim.get("invoices", p.id);
      if (!inv) return noSuch("invoice", p.id, "invoice");
      if (inv.status !== "open") return invalid(`Invoice is already ${inv.status}.`, { code: "invoice_not_editable" });
      const sub = c.sim.get("subscriptions", inv._subscription);
      if (c.b.payment_method) {
        const pm = c.sim.get("payment_methods", c.b.payment_method);
        if (!pm) return noSuch("PaymentMethod", c.b.payment_method, "payment_method");
        sub.default_payment_method = pm.id;
      }
      if (!payInvoice(c.sim, inv, sub)) return fail(402, "card_error", "Your card was declined.", { code: "card_declined" });
      if (["incomplete", "past_due"].includes(sub.status)) {
        const prior = sub.status;
        sub.status = "active";
        event(c.sim, "customer.subscription.updated", sub, { status: prior });
      }
      return out(c, inv);
    },
  ],

  // Events and webhook endpoints
  [
    "GET",
    "/v1/events",
    (c) => {
      const q = decodeForm(c.req.query);
      return list(c, "events", "/v1/events", (r) => !q.type || (String(q.type).endsWith("*") ? r.type.startsWith(String(q.type).slice(0, -1)) : r.type === q.type));
    },
  ],
  [
    "GET",
    "/v1/events/:id",
    (c, p) => {
      const ev = c.sim.get("events", p.id);
      return ev ? out(c, ev) : noSuch("event", p.id);
    },
  ],
  [
    "POST",
    "/v1/webhook_endpoints",
    (c) => {
      const bad = unknownParam(c.b, ["url", "enabled_events", "description", "api_version", "connect"]);
      if (bad) return bad;
      if (!c.b.url) return missing("url");
      if (!/^https?:\/\//.test(c.b.url)) return invalid("Invalid URL: must be an absolute http or https URL.", { param: "url" });
      const events: string[] = Array.isArray(c.b.enabled_events) ? c.b.enabled_events : [];
      if (!events.length) return missing("enabled_events");
      const secret = `whsec_${c.sim.id("k", 32, "").slice(1)}`;
      const we = c.sim.put("webhook_endpoints", {
        id: c.sim.id("we", 24),
        object: "webhook_endpoint",
        api_version: c.b.api_version ?? null,
        created: c.sim.nowSec(),
        description: c.b.description ?? null,
        enabled_events: events,
        livemode: false,
        metadata: meta(c.b.metadata),
        status: "enabled",
        url: c.b.url,
        _secret: secret,
      });
      return ok({ ...structuredClone(public_(we)), secret });
    },
  ],
  ["GET", "/v1/webhook_endpoints", (c) => list(c, "webhook_endpoints", "/v1/webhook_endpoints")],
  [
    "DELETE",
    "/v1/webhook_endpoints/:id",
    (c, p) => {
      if (!c.sim.get("webhook_endpoints", p.id)) return noSuch("webhook endpoint", p.id);
      delete c.sim.table("webhook_endpoints")[p.id];
      return ok({ id: p.id, object: "webhook_endpoint", deleted: true });
    },
  ],
  ["GET", "/v1/balance", (c) => ok(balance(c.sim))],

  // Checkout
  ["POST", "/v1/checkout/sessions", createSession],
  [
    "GET",
    "/v1/checkout/sessions",
    (c) => {
      const q = decodeForm(c.req.query);
      const email = q.customer_details?.email;
      return list(c, "checkout_sessions", "/v1/checkout/sessions", (r) => ["customer", "payment_intent", "subscription", "status"].every((k) => !q[k] || r[k] === q[k]) && (!email || r.customer_details?.email === email));
    },
  ],
  [
    "GET",
    "/v1/checkout/sessions/:id",
    (c, p) => {
      const cs = c.sim.get("checkout_sessions", p.id);
      return cs ? sessionOut(c, cs) : noSuch("checkout.session", p.id);
    },
  ],
  [
    "GET",
    "/v1/checkout/sessions/:id/line_items",
    (c, p) => {
      const cs = c.sim.get("checkout_sessions", p.id);
      return cs ? ok(expand(c, lineItems(c, cs))) : noSuch("checkout.session", p.id);
    },
  ],
  [
    "POST",
    "/v1/checkout/sessions/:id/expire",
    (c, p) => {
      const cs = c.sim.get("checkout_sessions", p.id);
      if (!cs) return noSuch("checkout.session", p.id);
      if (cs.status !== "open") return invalid(`Only Checkout Sessions with a status in ["open"] can be expired. This Checkout Session has a status of ${cs.status}.`);
      expireSession(c.sim, cs);
      return sessionOut(c, cs);
    },
  ],
];

// ---------- checkout ----------

const SESSION_FIELDS = ["mode", "line_items", "success_url", "cancel_url", "customer", "customer_email", "customer_creation", "client_reference_id", "expires_at", "payment_intent_data", "subscription_data", "allow_promotion_codes", "billing_address_collection", "locale", "payment_method_types", "payment_method_collection", "phone_number_collection", "submit_type", "ui_mode"];
const unmodelled = (what: string, param: string) => invalid(`understudy doesn't simulate ${what} yet.`, { param });

function createSession(c: C): Res {
  const b = c.b;
  if (b.discounts) return unmodelled("discounts on Checkout Sessions", "discounts");
  const bad = unknownParam(b, SESSION_FIELDS);
  if (bad) return bad;
  if (!b.mode) return missing("mode");
  if (!["payment", "setup", "subscription"].includes(b.mode)) return invalid("Invalid mode: must be one of payment, setup, or subscription", { param: "mode" });
  if (b.mode === "setup") return unmodelled("Checkout Sessions in setup mode", "mode");
  if (b.ui_mode && b.ui_mode !== "hosted_page") return unmodelled(`ui_mode ${b.ui_mode}`, "ui_mode");
  if (!Array.isArray(b.line_items) || !b.line_items.length) return missing("line_items");
  if (!b.success_url) return missing("success_url");
  for (const k of ["success_url", "cancel_url"]) if (b[k] && !/^https?:\/\/./i.test(b[k])) return invalid("Not a valid URL", { code: "url_invalid", param: k });
  if (b.customer && b.customer_email) return invalid("You may only specify one of these parameters: customer, customer_email.");
  const cus = b.customer && c.sim.get("customers", b.customer);
  if (b.customer && !cus) return noSuch("customer", b.customer, "customer");
  if (b.customer_creation && b.mode !== "payment") return invalid("`customer_creation` can only be used in `payment` mode.", { param: "customer_creation" });
  const now = c.sim.nowSec();
  const expires = int(b.expires_at) ?? now + 86400;
  if (!(expires >= now + 1800 && expires <= now + 86400)) return invalid("The `expires_at` timestamp must be between 30 minutes and 24 hours from Checkout Session creation.", { param: "expires_at" });

  const items: Json[] = [];
  for (const [i, it] of b.line_items.entries()) {
    const at = `line_items[${i}]`;
    const quantity = int(it.quantity);
    if (quantity === undefined) return missing(`${at}[quantity]`);
    if (Number.isNaN(quantity) || quantity < 1) return invalid(`Invalid integer: ${it.quantity}`, { param: `${at}[quantity]` });
    const price = it.price ? c.sim.get("prices", it.price) : it.price_data ? createPrice(c, it.price_data) : undefined;
    if (isRes(price)) return price;
    if (!price) return it.price ? noSuch("price", it.price, `${at}[price]`) : missing(`${at}[price]`);
    if (b.mode === "payment" && price.recurring) return invalid("You specified `payment` mode but passed a recurring price. Either switch to `subscription` mode or use only one-time prices.");
    const amount = price.unit_amount * quantity;
    items.push({ id: c.sim.id("li", 24), object: "item", amount_discount: 0, amount_subtotal: amount, amount_tax: 0, amount_total: amount, currency: price.currency, description: c.sim.get("products", price.product)?.name ?? null, price: structuredClone(public_(price)), quantity });
  }
  if (b.mode === "subscription" && !items.some((i) => i.price.recurring)) return invalid("You must provide at least one recurring price in `subscription` mode when using prices.");
  if (b.mode === "subscription" && items.some((i) => !i.price.recurring)) return unmodelled("one-time prices in subscription mode", "line_items");
  if (new Set(items.map((i) => i.currency)).size > 1) return invalid("All prices in a Checkout Session must have the same currency.", { param: "line_items" });
  const total = items.reduce((n, i) => n + i.amount_total, 0);
  if (b.mode === "payment" && total < 50 && items[0].currency === "usd") return invalid("The Checkout Session's total amount must convert to at least 50 cents.", { code: "amount_too_small" });

  const id = c.sim.id("cs_test", 58);
  const cs = c.sim.put("checkout_sessions", {
    id,
    object: "checkout.session",
    after_expiration: null,
    allow_promotion_codes: b.allow_promotion_codes === undefined ? null : bool(b.allow_promotion_codes),
    amount_subtotal: total,
    amount_total: total,
    automatic_tax: { enabled: false, liability: null, status: null },
    billing_address_collection: b.billing_address_collection ?? null,
    cancel_url: b.cancel_url ?? null,
    client_reference_id: b.client_reference_id ?? null,
    collected_information: null,
    consent: null,
    consent_collection: null,
    created: now,
    currency: items[0].currency,
    custom_fields: [],
    custom_text: { shipping_address: null, submit: null },
    customer: cus?.id ?? null,
    customer_creation: b.mode === "payment" ? (b.customer_creation ?? "if_required") : null,
    customer_details: null,
    customer_email: b.customer_email ?? null,
    expires_at: expires,
    invoice: null,
    invoice_creation: b.mode === "payment" ? { enabled: false, invoice_data: { account_tax_ids: null, custom_fields: null, description: null, footer: null, issuer: null, metadata: {}, rendering_options: null } } : null,
    livemode: false,
    locale: b.locale ?? null,
    metadata: meta(b.metadata),
    mode: b.mode,
    payment_intent: null,
    payment_link: null,
    payment_method_collection: b.payment_method_collection ?? "always",
    payment_method_options: {},
    payment_method_types: b.payment_method_types ?? ["card"],
    payment_status: "unpaid",
    phone_number_collection: { enabled: bool(b.phone_number_collection?.enabled) },
    recovered_from: null,
    return_url: null,
    setup_intent: null,
    shipping_address_collection: null,
    shipping_cost: null,
    shipping_options: [],
    status: "open",
    submit_type: b.submit_type ?? null,
    subscription: null,
    success_url: b.success_url,
    total_details: { amount_discount: 0, amount_shipping: 0, amount_tax: 0 },
    ui_mode: "hosted_page",
    url: `${c.sim.baseUrl}/c/pay/${id}`,
    _line_items: items,
    _payment_intent_data: b.payment_intent_data ?? {},
    _subscription_data: b.subscription_data ?? {},
    _payment_intent: null,
    _customer: cus?.id ?? null,
  });
  return sessionOut(c, cs);
}

function lineItems(c: C, cs: Json) {
  const q = decodeForm(c.req.query);
  const limit = Math.min(int(q.limit) || 10, 100);
  const from = q.starting_after ? cs._line_items.findIndex((i: Json) => i.id === q.starting_after) + 1 : 0;
  return { object: "list", data: structuredClone(cs._line_items.slice(from, from + limit)), has_more: cs._line_items.length > from + limit, url: `/v1/checkout/sessions/${cs.id}/line_items` };
}

/** The session, with its line items only when the caller expands them. */
function sessionOut(c: C, cs: Json): Res {
  const asked = [{ ...decodeForm(c.req.query), ...c.b }.expand ?? []].flat();
  const items = asked.some((x: string) => x.split(".")[0] === "line_items");
  return ok(expand(c, { ...structuredClone(public_(cs)), ...(items ? { line_items: lineItems(c, cs) } : {}) }));
}

function expireSession(sim: Sim, cs: Json) {
  Object.assign(cs, { status: "expired", url: null });
  event(sim, "checkout.session.expired", cs);
}

const CARD_CHOICES = Object.entries(CARDS).map(([id, k]) => {
  const brand = `${k.brand[0].toUpperCase()}${k.brand.slice(1)}${id.includes("debit") ? " debit" : ""}`;
  return { id, label: `${brand} ending ${k.last4}${k.decline ? ` (declines: ${k.decline.replaceAll("_", " ")})` : ""}` };
});

/** The page behind a session's `url`. Submitting it does what a paying customer would do. */
async function hostedPage(c: C): Promise<Res> {
  const cs = c.sim.get("checkout_sessions", c.req.path.split("/")[3] ?? "");
  // The page has no scripts and escapes what the caller sent; the policy backs that up.
  const html = (status: number, body: string): Res => ({ status, body, headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'", "cache-control": "no-store" } });
  if (!cs) return html(404, "<!doctype html><title>Checkout</title><p>There is no such checkout.");
  const submitted = c.req.method === "POST";
  if (cs.status !== "open") return html(submitted ? 410 : 200, closedPage(cs.status === "expired"));
  const known = cs._customer && c.sim.get("customers", cs._customer);
  const form = submitted ? c.b : { email: cs.customer_email ?? known?.email, name: known?.name };
  const show = (status: number, error?: string) => html(status, checkoutPage(cs, CARD_CHOICES, form, error));
  if (!submitted) return show(200);
  if (!form.email) return show(400, "Enter your email.");
  const card = CARDS[form.card];
  if (!card) return show(400, "Choose a card.");

  const call = async (path: string, body: Json) => ((await dispatch(routes, "POST", path, { ...c, b: body })) as Res).body;
  if (!cs._customer && (cs.mode === "subscription" || cs.customer_creation === "always")) cs._customer = (await call("/v1/customers", { email: form.email, name: form.name })).id;
  const pm = paymentMethod(c.sim, form.card)!;
  Object.assign(pm.billing_details, { email: form.email, name: form.name ?? null });

  if (cs.mode === "payment") {
    const f = cs._payment_intent_data;
    let pi: Json = cs._payment_intent && c.sim.get("payment_intents", cs._payment_intent);
    if (!pi) {
      pi = newPaymentIntent(c.sim, { amount: cs.amount_total, currency: cs.currency, customer: cs._customer, description: f.description, metadata: meta(f.metadata), capture_method: f.capture_method });
      cs._payment_intent = pi.id;
      event(c.sim, "payment_intent.created", pi);
    }
    Object.assign(pi, { payment_method: pm.id, status: "requires_confirmation" });
    const declined = confirm(c.sim, pi);
    if (declined) return show(402, declined.body.error.message);
    if (cs._customer && f.setup_future_usage) pm.customer = cs._customer;
    Object.assign(cs, { payment_intent: pi.id, payment_status: pi.status === "succeeded" ? "paid" : "unpaid" });
  } else {
    // Checkout keeps a declined customer on the page, so no subscription is started for them.
    const f = cs._subscription_data;
    if (card.decline && !f.trial_period_days) return show(402, card.message);
    pm.customer = cs._customer;
    const sub = await call("/v1/subscriptions", { customer: cs._customer, default_payment_method: pm.id, items: cs._line_items.map((i: Json) => ({ price: i.price.id, quantity: i.quantity })), trial_period_days: f.trial_period_days, description: f.description, metadata: f.metadata });
    if (sub.error) return show(400, sub.error.message);
    Object.assign(cs, { subscription: sub.id, invoice: sub.latest_invoice, payment_status: "paid" });
  }
  Object.assign(cs, { status: "complete", url: null, customer: cs._customer, customer_details: { address: null, email: form.email, name: form.name ?? null, phone: null, tax_exempt: "none", tax_ids: [] } });
  event(c.sim, "checkout.session.completed", cs);
  return { status: 303, body: "", headers: { location: cs.success_url.replaceAll("{CHECKOUT_SESSION_ID}", cs.id) } };
}

function createPrice(c: C, b: Json): Json | Res {
  const currency = currencyOf(b.currency);
  if (isRes(currency)) return currency;
  const unit = money(b.unit_amount, "unit_amount");
  if (isRes(unit)) return unit;
  const rec = b.recurring;
  if (rec && !["day", "week", "month", "year"].includes(rec.interval)) return invalid("Invalid recurring[interval]: must be one of day, week, month, or year", { param: "recurring[interval]" });
  let product = b.product;
  if (!product && !b.product_data) return invalid("You must specify either `product` or `product_data` when creating a price.", { code: "parameter_missing", param: "product" });
  if (product && !c.sim.get("products", product)) return noSuch("product", product, "product");
  if (!product) {
    if (!b.product_data.name) return missing("product_data[name]");
    product = c.sim.put("products", {
      id: c.sim.id("prod"),
      object: "product",
      active: true,
      created: c.sim.nowSec(),
      default_price: null,
      description: null,
      images: [],
      livemode: false,
      metadata: meta(b.product_data.metadata),
      name: b.product_data.name,
      updated: c.sim.nowSec(),
      url: null,
    }).id;
  }
  const price = c.sim.put("prices", {
    id: c.sim.id("price", 24),
    object: "price",
    active: b.active === undefined ? true : bool(b.active),
    billing_scheme: "per_unit",
    created: c.sim.nowSec(),
    currency,
    livemode: false,
    lookup_key: b.lookup_key ?? null,
    metadata: meta(b.metadata),
    nickname: b.nickname ?? null,
    product,
    recurring: rec ? { interval: rec.interval, interval_count: int(rec.interval_count) ?? 1, usage_type: "licensed", meter: null } : null,
    tax_behavior: "unspecified",
    type: rec ? "recurring" : "one_time",
    unit_amount: unit,
    unit_amount_decimal: String(unit),
  });
  event(c.sim, "price.created", price);
  return price;
}

function balance(sim: Sim) {
  const by: Record<string, number> = {};
  for (const ch of Object.values(sim.table("charges"))) if (ch.status === "succeeded") by[ch.currency] = (by[ch.currency] ?? 0) + ch.amount_captured - ch.amount_refunded;
  const available = Object.entries(by).map(([currency, amount]) => ({ amount, currency, source_types: { card: amount } }));
  return { object: "balance", available: available.length ? available : [{ amount: 0, currency: "usd", source_types: { card: 0 } }], livemode: false, pending: [{ amount: 0, currency: "usd", source_types: { card: 0 } }] };
}

// ---------- vendor ----------

function auth(req: Req): Res | undefined {
  const h = String(req.headers.authorization ?? "");
  let key = "";
  if (h.startsWith("Bearer ")) key = h.slice(7);
  else if (h.startsWith("Basic ")) key = Buffer.from(h.slice(6), "base64").toString().split(":")[0];
  if (!key) return fail(401, "invalid_request_error", "You did not provide an API key. You need to provide your API key in the Authorization header, using Bearer auth (e.g. 'Authorization: Bearer YOUR_SECRET_KEY').");
  if (/^(sk|rk)_live_/.test(key)) return fail(401, "invalid_request_error", "understudy only accepts test-mode keys. A live key was sent to a local simulator; rotate it if it was real.");
  if (!/^(sk|rk)_test_/.test(key)) return fail(401, "invalid_request_error", `Invalid API Key provided: ${key.slice(0, 8)}****${key.slice(-4)}`);
  return undefined;
}

export const stripe: Vendor = {
  name: "stripe",
  title: "Stripe",
  defaultPort: 4011,
  connect: (url) => {
    const u = new URL(url);
    return `new Stripe("sk_test_understudy", { host: "${u.hostname}", port: ${u.port}, protocol: "http" })`;
  },
  parseBody(raw, type) {
    if (!raw) return {};
    return type.includes("json") ? JSON.parse(raw) : decodeForm(raw);
  },
  async handle(req, sim) {
    // The payment page is for the customer, who has no API key.
    if (req.path.startsWith("/c/pay/")) return hostedPage({ req, sim, b: req.body ?? {} });
    const denied = auth(req);
    if (denied) return denied;
    const c: C = { req, sim, b: req.method === "GET" || req.method === "DELETE" ? {} : (req.body ?? {}) };
    const key = req.method === "POST" ? String(req.headers["idempotency-key"] ?? "") : "";
    const idem = (sim.extra.idempotency ??= {}) as Record<string, { body: string; path: string; res: Res }>;
    const bodyKey = JSON.stringify(c.b);
    if (key && idem[key]) {
      const prior = idem[key];
      if (prior.body !== bodyKey || prior.path !== req.path) {
        return fail(400, "idempotency_error", `Keys for idempotent requests can only be used with the same parameters they were first used with. Try using a key other than '${key}' if you meant to execute a different request.`);
      }
      return { ...structuredClone(prior.res), headers: { ...prior.res.headers, "idempotent-replayed": "true" } };
    }
    const res = (await dispatch(routes, req.method, req.path, c)) ?? fail(404, "invalid_request_error", `Unrecognized request URL (${req.method}: ${req.path}). Please see https://docs.stripe.com or we can help at https://support.stripe.com/.`);
    res.headers = { ...res.headers, "request-id": sim.id("req", 14), "stripe-version": String(req.headers["stripe-version"] ?? API_VERSION) };
    if (key && res.status < 500) idem[key] = { body: bodyKey, path: req.path, res: structuredClone(res) };
    return res;
  },
  pageParam: { name: "limit", default: 10 },
  rateLimit: { requests: 25, perMs: 1000, status: 429, note: "Stripe's test-mode limit, 25 requests per second" },
  rejected(status) {
    if (status === 401) return { status, body: { error: { type: "invalid_request_error", code: "api_key_expired", message: "Expired API Key provided: sk_test_****. This key was revoked." } } };
    if (status === 429) return { status, body: { error: { type: "invalid_request_error", code: "rate_limit", message: "Too many requests hit the API too quickly. We recommend an exponential backoff of your requests." } } };
    if (status === 409) return { status, body: { error: { type: "invalid_request_error", code: "lock_timeout", message: "This object cannot be accessed right now because another API request or Stripe process is currently accessing it." } } };
    return { status, body: { error: { type: "api_error", message: "An unexpected error occurred while processing your request." } } };
  },
  scenarios: {
    empty: { description: "No customers, products or payments.", load() {} },
    roastery: {
      description: "A small coffee subscription shop: 3 customers with cards, 2 plans, a kettle, 2 active subscriptions, an open checkout, a partly refunded payment and a declined one.",
      async load(sim) {
        const call = async (method: string, path: string, body: Json = {}) => {
          const res = await stripe.handle({ method, path, query: new URLSearchParams(), headers: { authorization: "Bearer sk_test_scenario" }, body }, sim);
          return res.body;
        };
        const prod = await call("POST", "/v1/products", { name: "Coffee subscription", description: "Freshly roasted beans, delivered" });
        const monthly = await call("POST", "/v1/prices", { product: prod.id, currency: "usd", unit_amount: "1800", recurring: { interval: "month" }, lookup_key: "beans_monthly", nickname: "Monthly bag" });
        await call("POST", "/v1/prices", { product: prod.id, currency: "usd", unit_amount: "18000", recurring: { interval: "year" }, lookup_key: "beans_yearly", nickname: "Yearly" });
        const kettle = await call("POST", "/v1/products", { name: "Gooseneck kettle", default_price_data: { currency: "usd", unit_amount: "6500" } });
        const people = [
          { email: "ada@example.com", name: "Ada Park", card: "pm_card_visa" },
          { email: "ben@example.com", name: "Ben Ortiz", card: "pm_card_mastercard" },
          { email: "cleo@example.com", name: "Cleo Hart", card: "pm_card_chargeDeclinedInsufficientFunds" },
        ];
        const made: { cus: Json; pm: Json }[] = [];
        for (const p of people) {
          const cus = await call("POST", "/v1/customers", { email: p.email, name: p.name, metadata: { source: "scenario" } });
          const pm = await call("POST", `/v1/payment_methods/${p.card}/attach`, { customer: cus.id });
          await call("POST", `/v1/customers/${cus.id}`, { invoice_settings: { default_payment_method: pm.id } });
          made.push({ cus, pm });
        }
        for (const { cus } of made.slice(0, 2)) await call("POST", "/v1/subscriptions", { customer: cus.id, items: [{ price: monthly.id }] });
        const paid = await call("POST", "/v1/payment_intents", { amount: "6500", currency: "usd", customer: made[0].cus.id, payment_method: made[0].pm.id, confirm: "true", description: kettle.name });
        await call("POST", "/v1/refunds", { payment_intent: paid.id, amount: "1500", reason: "requested_by_customer" });
        await call("POST", "/v1/payment_intents", { amount: "6500", currency: "usd", customer: made[2].cus.id, payment_method: made[2].pm.id, confirm: "true", description: kettle.name });
        await call("POST", "/v1/checkout/sessions", { mode: "payment", customer: made[1].cus.id, success_url: "https://example.com/thanks?session_id={CHECKOUT_SESSION_ID}", cancel_url: "https://example.com/cart", line_items: [{ price: kettle.default_price, quantity: "1" }] });
      },
    },
  },
  async onAdvance(sim, _from, to) {
    // Renew every subscription whose period ended and expire unpaid checkouts, in time order.
    for (let guard = 0; guard < 10_000; guard++) {
      const due = Object.values(sim.table("subscriptions"))
        .filter((s) => ["active", "trialing", "past_due"].includes(s.status) && s.items.data[0].current_period_end * 1000 <= to)
        .sort((a, b) => a.items.data[0].current_period_end - b.items.data[0].current_period_end)[0];
      const late = Object.values(sim.table("checkout_sessions"))
        .filter((s) => s.status === "open" && s.expires_at * 1000 <= to)
        .sort((a, b) => a.expires_at - b.expires_at)[0];
      if (late && !(due?.items.data[0].current_period_end < late.expires_at)) {
        sim.clock = late.expires_at * 1000;
        expireSession(sim, late);
        continue;
      }
      if (!due) break;
      const end = due.items.data[0].current_period_end;
      sim.clock = end * 1000;
      if (due.cancel_at_period_end) {
        endSubscription(sim, due);
        continue;
      }
      const before = due.status;
      setPeriod(due, end);
      const paid = invoice(sim, due, "subscription_cycle");
      due.status = paid ? "active" : "past_due";
      if (before !== due.status) event(sim, "customer.subscription.updated", due, { status: before });
    }
    sim.clock = to;
  },
};
