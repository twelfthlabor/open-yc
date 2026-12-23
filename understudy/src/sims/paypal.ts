// A local, stateful stand-in for PayPal's REST APIs: OAuth client-credentials tokens, Orders v2
// (create, get, patch, buyer approval, capture, authorize) and Payments v2 (captures, refunds),
// written from PayPal's public reference. The buyer step is simulated: open the order's
// "approve" link (GET /checkoutnow?token=ORDER_ID) to approve, as a buyer would on paypal.com.
import { createHash, createHmac } from "node:crypto";
import { decodeForm } from "../core/form.ts";
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

type C = { req: Req; sim: Sim; b: Json; base: string };
type Obj = Record<string, Json>;

const debugId = (sim: Sim) => createHash("md5").update(`${sim.seed}:dbg:${sim.next("debug")}`).digest("hex").slice(0, 13);
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const pid = (sim: Sim, prefix: string) => sim.id(prefix, 17, "").toUpperCase().slice(prefix.length);

function problem(sim: Sim, status: number, name: string, message: string, details: Obj[] = []): Res {
  return { status, body: { name, message, debug_id: debugId(sim), details, links: [{ href: `https://developer.paypal.com/api/rest/reference/orders/v2/errors/#${details[0]?.issue ?? name}`, rel: "information_link", method: "GET" }] } };
}
const unprocessable = (c: C, issue: string, description: string) => problem(c.sim, 422, "UNPROCESSABLE_ENTITY", "The requested action could not be performed, semantically incorrect, or failed business validation.", [{ issue, description }]);
const invalid = (c: C, field: string, issue: string, description: string, value?: Json) => problem(c.sim, 400, "INVALID_REQUEST", "Request is not well-formed, syntactically incorrect, or violates schema.", [{ field, ...(value !== undefined ? { value: String(value) } : {}), location: "body", issue, description }]);
const notFound = (c: C) => problem(c.sim, 404, "RESOURCE_NOT_FOUND", "The specified resource does not exist.", [{ issue: "INVALID_RESOURCE_ID", description: "Specified resource ID does not exist. Please check the resource ID and try again." }]);

// ---------- money ----------

const MONEY = /^\d{1,10}(\.\d{1,2})?$/;
const ZERO_DECIMAL = new Set(["JPY", "HUF", "TWD"]);
const cents = (v: string) => Math.round(Number(v) * 100);
const money = (n: number, currency: string) => ({ currency_code: currency, value: ZERO_DECIMAL.has(currency) ? String(Math.round(n / 100)) : (n / 100).toFixed(2) });
/** PayPal's standard US checkout rate: 3.49% + $0.49. */
const fee = (gross: number) => Math.round(gross * 0.0349) + 49;

// ---------- views ----------

function orderLinks(c: C, o: Obj) {
  const self = `${c.base}/v2/checkout/orders/${o.id}`;
  const links: Obj[] = [{ href: self, rel: "self", method: "GET" }];
  if (o.status === "CREATED" || o.status === "PAYER_ACTION_REQUIRED") links.push({ href: `${c.base}/checkoutnow?token=${o.id}`, rel: o.status === "CREATED" ? "approve" : "payer-action", method: "GET" });
  if (o.status !== "COMPLETED") links.push({ href: self, rel: "update", method: "PATCH" });
  if (o.status === "APPROVED") links.push({ href: `${self}/${o.intent === "CAPTURE" ? "capture" : "authorize"}`, rel: o.intent === "CAPTURE" ? "capture" : "authorize", method: "POST" });
  return links;
}

function captureOut(c: C, cap: Obj) {
  const cur = cap.currency;
  return {
    id: cap.id,
    status: cap.status,
    amount: money(cap.amount, cur),
    final_capture: true,
    seller_protection: { status: "ELIGIBLE", dispute_categories: ["ITEM_NOT_RECEIVED", "UNAUTHORIZED_TRANSACTION"] },
    seller_receivable_breakdown: { gross_amount: money(cap.amount, cur), paypal_fee: money(cap.fee, cur), net_amount: money(cap.amount - cap.fee, cur) },
    ...(cap.invoice_id ? { invoice_id: cap.invoice_id } : {}),
    links: [
      { href: `${c.base}/v2/payments/captures/${cap.id}`, rel: "self", method: "GET" },
      { href: `${c.base}/v2/payments/captures/${cap.id}/refund`, rel: "refund", method: "POST" },
      { href: `${c.base}/v2/checkout/orders/${cap.order}`, rel: "up", method: "GET" },
    ],
    create_time: iso(cap.created),
    update_time: iso(cap.updated),
  };
}

function refundOut(c: C, r: Obj) {
  const cur = r.currency;
  return {
    id: r.id,
    status: "COMPLETED",
    amount: money(r.amount, cur),
    seller_payable_breakdown: { gross_amount: money(r.amount, cur), paypal_fee: money(r.fee, cur), net_amount: money(r.amount - r.fee, cur), total_refunded_amount: money(r.total, cur) },
    ...(r.note ? { note_to_payer: r.note } : {}),
    links: [
      { href: `${c.base}/v2/payments/refunds/${r.id}`, rel: "self", method: "GET" },
      { href: `${c.base}/v2/payments/captures/${r.capture}`, rel: "up", method: "GET" },
    ],
    create_time: iso(r.created),
    update_time: iso(r.created),
  };
}

function orderOut(c: C, o: Obj) {
  const units = o.purchase_units.map((u: Obj) => {
    const caps = Object.values(c.sim.table("captures")).filter((x) => x.order === o.id && x.unit === u.reference_id);
    const auths = Object.values(c.sim.table("authorizations")).filter((x) => x.order === o.id && x.unit === u.reference_id);
    if (!caps.length && !auths.length) return u;
    const payments: Obj = {};
    if (caps.length) payments.captures = caps.map((x) => captureOut(c, x));
    if (auths.length) payments.authorizations = auths.map((x) => ({ id: x.id, status: x.status, amount: money(x.amount, x.currency), expiration_time: iso(x.created + 29 * 864e5), create_time: iso(x.created), update_time: iso(x.created) }));
    return { ...u, payments };
  });
  return {
    id: o.id,
    intent: o.intent,
    status: o.status,
    purchase_units: units,
    ...(o.payer ? { payer: o.payer, payment_source: { paypal: { email_address: o.payer.email_address, account_id: o.payer.payer_id, account_status: "VERIFIED", name: o.payer.name } } } : {}),
    create_time: iso(o.created),
    ...(o.updated !== o.created ? { update_time: iso(o.updated) } : {}),
    links: orderLinks(c, o),
  };
}

function event(c: C, type: string, resourceType: string, resource: Obj) {
  c.sim.emit(type, { id: `WH-${pid(c.sim, "wh")}`, event_version: "1.0", create_time: iso(c.sim.clock), resource_type: resourceType, resource_version: "2.0", event_type: type, resource }, c.sim.forwards.map((url) => ({ url, headers: () => ({}) })));
}

// ---------- validation ----------

function validateUnits(c: C, units: Json): Res | undefined {
  if (!Array.isArray(units) || !units.length) return invalid(c, "/purchase_units", "MISSING_REQUIRED_PARAMETER", "A required field / parameter is missing.");
  if (units.length > 10) return invalid(c, "/purchase_units", "INVALID_ARRAY_MAX_ITEMS", "The number of items in an array parameter is too large.");
  const refs = new Set<string>();
  for (const u of units) {
    const ref = u.reference_id ?? "default";
    if (refs.has(ref)) return unprocessable(c, "DUPLICATE_REFERENCE_ID", "`reference_id` must be unique if multiple `purchase_unit` are provided.");
    refs.add(ref);
    const a = u.amount;
    const at = `/purchase_units/@reference_id=='${ref}'/amount`;
    if (!a?.currency_code) return invalid(c, `${at}/currency_code`, "MISSING_REQUIRED_PARAMETER", "A required field / parameter is missing.");
    if (!MONEY.test(String(a.value ?? ""))) return invalid(c, `${at}/value`, "INVALID_PARAMETER_SYNTAX", "The value of a field does not conform to the expected format.", a.value);
    if (ZERO_DECIMAL.has(a.currency_code) && String(a.value).includes(".")) return unprocessable(c, "DECIMAL_PRECISION", "If the currency supports decimals, only two decimal place precision is supported.");
    if (cents(a.value) <= 0) return unprocessable(c, "CANNOT_BE_ZERO_OR_NEGATIVE", "Must be greater than zero.");
    const bd = a.breakdown;
    if (bd) {
      const part = (k: string) => (bd[k] ? cents(bd[k].value) : 0);
      const total = part("item_total") + part("tax_total") + part("shipping") + part("handling") + part("insurance") - part("shipping_discount") - part("discount");
      if (total !== cents(a.value)) return unprocessable(c, "AMOUNT_MISMATCH", "Should equal item_total + tax_total + shipping + handling + insurance - shipping_discount - discount.");
    }
    if (Array.isArray(u.items) && u.items.length) {
      if (!bd?.item_total) return unprocessable(c, "ITEM_TOTAL_REQUIRED", "If item details are specified (items.unit_amount and items.quantity) corresponding amount.breakdown.item_total is required.");
      const sum = u.items.reduce((s: number, it: Obj) => s + cents(it.unit_amount?.value ?? "0") * Number(it.quantity ?? 1), 0);
      if (sum !== cents(bd.item_total.value)) return unprocessable(c, "ITEM_TOTAL_MISMATCH", "Should equal sum of (unit_amount * quantity) across all items for a given purchase_unit.");
    }
  }
  return undefined;
}

// ---------- tokens ----------

// Tokens are signed rather than stored, so a token an SDK cached stays valid across resets, as a
// real one would; the expiry (on the simulated clock) is inside the token.
const TOKEN_KEY = "understudy-paypal-token-key";
const sign = (expires: string) => createHmac("sha256", TOKEN_KEY).update(expires).digest("base64url").slice(0, 40);
const issueToken = (expires: number) => `A21AA${expires.toString(36)}.${sign(expires.toString(36))}`;
function tokenExpiry(token: string): number | undefined {
  const m = /^A21AA([0-9a-z]+).(.+)$/.exec(token);
  return m && sign(m[1]) === m[2] ? parseInt(m[1], 36) : undefined;
}

// ---------- routes ----------

function withOrder(fn: (c: C, o: Obj) => Res) {
  return (c: C, p: Record<string, string>) => {
    const o = c.sim.get("orders", p.id);
    return o ? fn(c, o) : notFound(c);
  };
}

function settle(c: C, o: Obj, kind: "capture" | "authorize"): Res {
  const wanted = o.intent === "CAPTURE" ? "capture" : "authorize";
  if (kind !== wanted) return unprocessable(c, "ACTION_DOES_NOT_MATCH_INTENT", `Order was created with an intent to '${o.intent}'. Please use /v2/checkout/orders/{order_id}/${wanted} to complete the transaction.`);
  if (o.status === "COMPLETED") return unprocessable(c, "ORDER_ALREADY_CAPTURED", "Order already captured. If 'intent=CAPTURE' only one capture per order is allowed.");
  if (o.status !== "APPROVED") return unprocessable(c, "ORDER_NOT_APPROVED", "Payer has not yet approved the Order for payment. Please redirect the payer to the 'rel':'approve' url returned as part of the HATEOAS links within the Create Order call or provide a valid payment_source in the request.");
  for (const u of o.purchase_units) {
    const amount = cents(u.amount.value);
    const row = c.sim.put(kind === "capture" ? "captures" : "authorizations", { id: pid(c.sim, kind === "capture" ? "cap" : "auth"), order: o.id, unit: u.reference_id, amount, currency: u.amount.currency_code, fee: fee(amount), invoice_id: u.invoice_id, status: kind === "capture" ? "COMPLETED" : "CREATED", created: c.sim.clock, updated: c.sim.clock });
    if (kind === "capture") event(c, "PAYMENT.CAPTURE.COMPLETED", "capture", captureOut(c, row));
    else event(c, "PAYMENT.AUTHORIZATION.CREATED", "authorization", { id: row.id, status: row.status, amount: money(row.amount, row.currency) });
  }
  o.status = "COMPLETED";
  o.updated = c.sim.clock;
  return { status: 201, body: orderOut(c, o) };
}

/** RFC 6902 patches, on the purchase-unit paths PayPal allows. */
function applyPatch(c: C, o: Obj, ops: Json): Res | undefined {
  if (!Array.isArray(ops)) return invalid(c, "/", "MALFORMED_REQUEST_JSON", "The request JSON is not well formed.");
  for (const op of ops) {
    const m = /^\/purchase_units\/@reference_id=='([^']+)'\/(amount|description|custom_id|invoice_id|soft_descriptor|items)$/.exec(String(op.path ?? ""));
    if (!m || !["replace", "add", "remove"].includes(op.op)) return unprocessable(c, "PATCH_PATH_NOT_SUPPORTED", `The specified field cannot be patched: ${op.path}`);
    const u = o.purchase_units.find((x: Obj) => x.reference_id === m[1]);
    if (!u) return unprocessable(c, "INVALID_PATCH_OPERATION", `Purchase unit with reference_id '${m[1]}' not found.`);
    if (op.op === "remove") delete u[m[2]];
    else u[m[2]] = op.value;
  }
  return validateUnits(c, o.purchase_units);
}

const routes: Route<C>[] = [
  [
    "POST",
    "/v1/oauth2/token",
    (c) => {
      const auth = String(c.req.headers.authorization ?? "");
      const [id, secret] = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString().split(":") : [];
      if (!id || !secret) return { status: 401, body: { error: "invalid_client", error_description: "Client Authentication failed" } };
      if (c.b?.grant_type !== "client_credentials") return { status: 400, body: { error: "unsupported_grant_type", error_description: "Grant Type is NULL" } };
      const token = issueToken(c.sim.clock + 32_400_000);
      return { status: 200, body: { scope: "https://uri.paypal.com/services/payments/payment https://uri.paypal.com/services/payments/refund", access_token: token, token_type: "Bearer", app_id: "APP-80W284485P519543T", expires_in: 32400, nonce: `${iso(c.sim.clock)}${debugId(c.sim)}` } };
    },
  ],
  [
    "POST",
    "/v2/checkout/orders",
    (c) => {
      const b = c.b ?? {};
      // PayPal-Request-Id makes create idempotent: a repeated id returns the first order.
      const rid = c.req.headers["paypal-request-id"] ? String(c.req.headers["paypal-request-id"]) : undefined;
      const prior = rid ? c.sim.get("requests", rid) : undefined;
      if (prior) return { status: 200, body: orderOut(c, c.sim.get("orders", prior.order)) };
      if (!["CAPTURE", "AUTHORIZE"].includes(b.intent)) return invalid(c, "/intent", b.intent ? "INVALID_PARAMETER_VALUE" : "MISSING_REQUIRED_PARAMETER", "The value of a field is invalid or missing.", b.intent);
      const bad = validateUnits(c, b.purchase_units);
      if (bad) return bad;
      const o = c.sim.put("orders", {
        id: pid(c.sim, "ord"),
        intent: b.intent,
        status: b.payment_source?.paypal ? "PAYER_ACTION_REQUIRED" : "CREATED",
        purchase_units: b.purchase_units.map((u: Obj) => ({ ...u, reference_id: u.reference_id ?? "default", payee: { email_address: "merchant@harbor.example", merchant_id: "UNDERSTUDYMERCH" } })),
        return_url: b.payment_source?.paypal?.experience_context?.return_url,
        created: c.sim.clock,
        updated: c.sim.clock,
      });
      if (rid) c.sim.put("requests", { id: rid, order: o.id });
      event(c, "CHECKOUT.ORDER.CREATED", "checkout-order", orderOut(c, o));
      return { status: 201, body: orderOut(c, o) };
    },
  ],
  ["GET", "/v2/checkout/orders/:id", withOrder((c, o) => ({ status: 200, body: orderOut(c, o) }))],
  [
    "PATCH",
    "/v2/checkout/orders/:id",
    withOrder((c, o) => {
      if (o.status === "COMPLETED") return unprocessable(c, "ORDER_ALREADY_COMPLETED", "The order cannot be patched after it is completed.");
      const before = JSON.stringify(o.purchase_units);
      const bad = applyPatch(c, o, c.b);
      if (bad) {
        o.purchase_units = JSON.parse(before);
        return bad;
      }
      o.updated = c.sim.clock;
      return { status: 204, body: "" };
    }),
  ],
  ["POST", "/v2/checkout/orders/:id/capture", withOrder((c, o) => settle(c, o, "capture"))],
  ["POST", "/v2/checkout/orders/:id/authorize", withOrder((c, o) => settle(c, o, "authorize"))],
  [
    "GET",
    "/v2/payments/captures/:id",
    (c, p) => {
      const cap = c.sim.get("captures", p.id);
      return cap ? { status: 200, body: captureOut(c, cap) } : notFound(c);
    },
  ],
  [
    "POST",
    "/v2/payments/captures/:id/refund",
    (c, p) => {
      const cap = c.sim.get("captures", p.id);
      if (!cap) return notFound(c);
      if (cap.status === "REFUNDED") return unprocessable(c, "CAPTURE_FULLY_REFUNDED", "The capture has already been fully refunded.");
      const already = Object.values(c.sim.table("refunds")).filter((r) => r.capture === cap.id).reduce((s, r) => s + r.amount, 0);
      const want = c.b?.amount;
      if (want && want.currency_code !== cap.currency) return unprocessable(c, "REFUND_CURRENCY_MISMATCH", "Refund must be in the same currency as the capture.");
      if (want && !MONEY.test(String(want.value ?? ""))) return invalid(c, "/amount/value", "INVALID_PARAMETER_SYNTAX", "The value of a field does not conform to the expected format.", want.value);
      const amount = want ? cents(want.value) : cap.amount - already;
      if (amount <= 0) return unprocessable(c, "CANNOT_BE_ZERO_OR_NEGATIVE", "Must be greater than zero.");
      if (already + amount > cap.amount) return unprocessable(c, "REFUND_AMOUNT_EXCEEDED", "The refund amount must be less than or equal to the capture amount that has not yet been refunded.");
      const full = already + amount === cap.amount;
      // shortcut: the percentage fee comes back pro rata and the fixed $0.49 only on the refund that completes it; PayPal's actual fee-return policy varies by account and region.
      const refundFee = Math.round((cap.fee - 49) * (amount / cap.amount)) + (full ? 49 : 0);
      const r = c.sim.put("refunds", { id: pid(c.sim, "ref"), capture: cap.id, amount, currency: cap.currency, fee: refundFee, total: already + amount, note: c.b?.note_to_payer, created: c.sim.clock });
      cap.status = full ? "REFUNDED" : "PARTIALLY_REFUNDED";
      cap.updated = c.sim.clock;
      event(c, "PAYMENT.CAPTURE.REFUNDED", "refund", refundOut(c, r));
      return { status: 201, body: refundOut(c, r) };
    },
  ],
  [
    "GET",
    "/v2/payments/refunds/:id",
    (c, p) => {
      const r = c.sim.get("refunds", p.id);
      return r ? { status: 200, body: refundOut(c, r) } : notFound(c);
    },
  ],
];

/** The buyer's side: approving on the hosted checkout page. Takes no API token, like the real page. */
function approve(c: C, token: string | null): Res {
  const o = token ? c.sim.get("orders", token) : undefined;
  if (!o) return { status: 404, body: "This checkout session doesn't exist." };
  if (o.status === "CREATED" || o.status === "PAYER_ACTION_REQUIRED") {
    o.status = "APPROVED";
    o.payer = { name: { given_name: "Pat", surname: "Buyer" }, email_address: "buyer@personal.example", payer_id: "BUYERUNDERSTUDY", address: { country_code: "US" } };
    o.updated = c.sim.clock;
    event(c, "CHECKOUT.ORDER.APPROVED", "checkout-order", orderOut(c, o));
  }
  if (o.return_url) return { status: 302, body: "", headers: { location: `${o.return_url}${o.return_url.includes("?") ? "&" : "?"}token=${o.id}&PayerID=${o.payer?.payer_id ?? ""}` } };
  return { status: 200, body: { approved: true, order: o.id, status: o.status } };
}

const PAYEE = { email_address: "merchant@harbor.example", merchant_id: "UNDERSTUDYMERCH" };

export const paypal: Vendor = {
  name: "paypal",
  title: "PayPal",
  defaultPort: 4026,
  connect: (url) => `PayPal's SDK only knows its own hosts: run under \`understudy exec\`, or send api-m.sandbox.paypal.com requests to ${url}`,
  parseBody(raw, type) {
    if (!raw) return {};
    return type.includes("json") ? JSON.parse(raw) : decodeForm(raw);
  },
  async handle(req, sim) {
    const c: C = { req, sim, b: req.body, base: `http://${String(req.headers.host ?? `127.0.0.1:${sim.port}`)}` };
    if (req.method === "GET" && req.path === "/checkoutnow") return approve(c, req.query.get("token"));
    if (req.path !== "/v1/oauth2/token") {
      const token = /^Bearer (\S+)/.exec(String(req.headers.authorization ?? ""))?.[1];
      const expires = token ? tokenExpiry(token) : undefined;
      if (expires === undefined || expires < sim.clock) return { status: 401, body: { error: "invalid_token", error_description: expires === undefined ? "Token signature verification failed" : "Access Token Expired" } };
    }
    return (await dispatch(routes, req.method, req.path, c)) ?? problem(sim, 404, "RESOURCE_NOT_FOUND", "The specified resource does not exist.");
  },
  pageParam: { name: "page_size", default: 20 },
  rateLimit: { requests: 50, perMs: 1000, status: 429, note: "about 50 requests per second" },
  rejected(status, sim) {
    if (status === 401) return { status, body: { error: "invalid_token", error_description: "Access Token Expired" } };
    if (status === 429) return { ...problem(sim, 429, "RATE_LIMIT_REACHED", "Too many requests. Blocked due to rate limiting."), headers: { "retry-after": "1" } };
    return problem(sim, status, "INTERNAL_SERVER_ERROR", "An internal server error occurred.");
  },
  scenarios: {
    empty: { description: "A merchant account with no orders.", load() {} },
    shop: {
      description: "Harbor Coffee's PayPal: one captured $36.00 order (a bag and two mugs) and one $17.50 order still waiting for the buyer.",
      load(sim) {
        sim.clock += 3_600_000;
        const done = sim.put("orders", {
          id: pid(sim, "ord"),
          intent: "CAPTURE",
          status: "COMPLETED",
          purchase_units: [{ reference_id: "default", description: "House Blend and 2 mugs", invoice_id: "HC-1001", amount: { currency_code: "USD", value: "36.00", breakdown: { item_total: { currency_code: "USD", value: "36.00" } } }, items: [{ name: "House Blend 340g", quantity: "1", unit_amount: { currency_code: "USD", value: "18.00" } }, { name: "Harbor mug", quantity: "2", unit_amount: { currency_code: "USD", value: "9.00" } }], payee: PAYEE }],
          payer: { name: { given_name: "Pat", surname: "Buyer" }, email_address: "buyer@personal.example", payer_id: "BUYERUNDERSTUDY", address: { country_code: "US" } },
          created: sim.clock,
          updated: sim.clock,
        });
        sim.put("captures", { id: pid(sim, "cap"), order: done.id, unit: "default", amount: 3600, currency: "USD", fee: fee(3600), invoice_id: "HC-1001", status: "COMPLETED", created: sim.clock, updated: sim.clock });
        sim.clock += 3_600_000;
        sim.put("orders", { id: pid(sim, "ord"), intent: "CAPTURE", status: "CREATED", purchase_units: [{ reference_id: "default", description: "Decaf 340g", amount: { currency_code: "USD", value: "17.50" }, payee: PAYEE }], created: sim.clock, updated: sim.clock });
      },
    },
  },
};
