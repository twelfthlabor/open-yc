// A local, stateful stand-in for the Resend email API, written from Resend's public API reference.
// Point the official SDK at it with new Resend("re_x", { baseUrl: "<base>" }) or RESEND_BASE_URL.
// Nothing is ever emailed: sends land in the state and the event log, and webhooks (signed with the
// Standard Webhooks scheme Resend uses) go only to URLs you forward to.
import { createHash, createHmac } from "node:crypto";
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

/** Signing secret for `--forward resend=URL` deliveries, in Resend's whsec_<base64> format. */
export const RESEND_WEBHOOK_SECRET = `whsec_${Buffer.from("understudy-resend-signing-key-32b").toString("base64")}`;

type C = { req: Req; sim: Sim; b: Json; q: URLSearchParams };

const ok = (body: Json, status = 200): Res => ({ status, body });
const fail = (statusCode: number, name: string, message: string): Res => ({ status: statusCode, body: { statusCode, name, message } });
const invalid = (message: string) => fail(422, "validation_error", message);
const notFound = (what: string) => fail(404, "not_found", `${what} not found`);

/** Resend's own test inboxes: deliver, bounce, or complain on purpose. */
const TEST_INBOXES: Record<string, string> = { "delivered@resend.dev": "delivered", "bounced@resend.dev": "bounced", "complained@resend.dev": "complained" };
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

function uuid(sim: Sim) {
  const h = createHash("sha1").update(`${sim.seed}:uuid:${sim.next("uuid")}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Resend's timestamp format, e.g. "2026-01-01 00:00:00.000000+00". */
const stamp = (ms: number) => `${new Date(ms).toISOString().replace("T", " ").replace("Z", "")}000+00`;

/** "Ada <ada@example.com>" or "ada@example.com" -> the address. */
function address(v: string) {
  const m = /<([^>]+)>\s*$/.exec(v);
  return (m ? m[1] : v).trim().toLowerCase();
}

const list = (v: Json): string[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);

function page(c: C, rows: Json[]): Res {
  const limit = Number(c.q.get("limit") ?? 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return invalid("The `limit` parameter must be between 1 and 100.");
  let start = 0;
  const after = c.q.get("after");
  if (after) {
    const i = rows.findIndex((r) => r.id === after);
    if (i < 0) return invalid("The `after` cursor is not valid.");
    start = i + 1;
  }
  return ok({ object: "list", has_more: start + limit < rows.length, data: rows.slice(start, start + limit) });
}

function event(sim: Sim, type: string, data: Json) {
  const body = { type, created_at: new Date(sim.clock).toISOString(), data };
  sim.emit(
    type,
    body,
    sim.forwards.map((url) => ({
      url,
      headers: (raw: string) => {
        const id = `msg_${uuid(sim).replace(/-/g, "")}`;
        const ts = String(Math.floor(Date.now() / 1000));
        const key = Buffer.from(RESEND_WEBHOOK_SECRET.slice("whsec_".length), "base64");
        const sig = createHmac("sha256", key).update(`${id}.${ts}.${raw}`).digest("base64");
        return { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${sig}`, "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` };
      },
    })),
  );
}

function emailEventData(e: Json) {
  return { email_id: e.id, from: e.from, to: e.to, subject: e.subject, created_at: e.created_at, tags: e.tags };
}

/** Move a sent email through its events: sent, then delivered, bounced or complained. */
function deliver(sim: Sim, e: Json) {
  e.last_event = "sent";
  event(sim, "email.sent", emailEventData(e));
  const outcome = e.to.map((t: string) => TEST_INBOXES[address(t)]).find((o: string | undefined) => o && o !== "delivered") ?? "delivered";
  e.last_event = outcome;
  if (outcome === "complained") event(sim, "email.delivered", emailEventData(e));
  event(sim, `email.${outcome}`, emailEventData(e));
}

const isRes = (v: Json): v is Res => v && typeof v === "object" && "status" in v && "body" in v && !("object" in v);

/** Validate one email payload; returns an error or the record to store. */
function buildEmail(c: C, b: Json): Res | Json {
  if (!b || typeof b !== "object" || Array.isArray(b)) return invalid("Invalid request body.");
  if (!b.from) return fail(422, "missing_required_field", "Missing `from` field.");
  if (!EMAIL_RE.test(address(String(b.from)))) return invalid("Invalid `from` field. The email address needs to follow the `email@example.com` or `Name <email@example.com>` format.");
  const to = list(b.to);
  if (!to.length) return fail(422, "missing_required_field", "Missing `to` field.");
  if (to.length > 50) return invalid("Too many recipients. The `to` field supports a maximum of 50 recipients.");
  for (const t of [...to, ...list(b.cc), ...list(b.bcc), ...list(b.reply_to)]) if (!EMAIL_RE.test(address(t))) return invalid("Invalid `to` field. The email address needs to follow the `email@example.com` or `Name <email@example.com>` format.");
  if (!b.subject) return fail(422, "missing_required_field", "Missing `subject` field.");
  if (!b.html && !b.text && !b.template) return fail(422, "missing_required_field", "Missing `html` or `text` field.");
  const domain = address(String(b.from)).split("@")[1];
  if (domain !== "resend.dev") {
    const d = Object.values(c.sim.table("domains")).find((x) => x.name === domain);
    if (!d || d.status !== "verified") return fail(403, "validation_error", `The ${domain} domain is not verified. Please, add and verify your domain on https://resend.com/domains`);
  }
  let scheduled: string | null = null;
  if (b.scheduled_at) {
    const t = Date.parse(String(b.scheduled_at));
    if (Number.isNaN(t)) return invalid("Invalid `scheduled_at` field. Use an ISO 8601 date.");
    if (t <= c.sim.clock) return invalid("The `scheduled_at` date must be in the future.");
    scheduled = new Date(t).toISOString();
  }
  return {
    object: "email",
    id: uuid(c.sim),
    to,
    from: String(b.from),
    created_at: stamp(c.sim.clock),
    subject: String(b.subject),
    html: b.html ?? null,
    text: b.text ?? null,
    bcc: list(b.bcc),
    cc: list(b.cc),
    reply_to: list(b.reply_to),
    last_event: scheduled ? "scheduled" : "queued",
    scheduled_at: scheduled,
    tags: b.tags ?? [],
  };
}

function contact(c: C, ref: string) {
  return c.sim.get("contacts", ref) ?? Object.values(c.sim.table("contacts")).find((x) => x.email === ref.toLowerCase());
}

const routes: Route<C>[] = [
  [
    "POST",
    "/emails",
    (c) => {
      const e = buildEmail(c, c.b);
      if (isRes(e)) return e;
      c.sim.put("emails", e);
      if (!e.scheduled_at) deliver(c.sim, e);
      return ok({ id: e.id });
    },
  ],
  [
    "POST",
    "/emails/batch",
    (c) => {
      if (!Array.isArray(c.b) || !c.b.length) return invalid("The request body must be a non-empty array of emails.");
      if (c.b.length > 100) return invalid("Too many emails. The batch endpoint accepts at most 100 emails.");
      if (c.b.some((x: Json) => x?.scheduled_at)) return invalid("`scheduled_at` is not supported in batch requests.");
      const built: Json[] = [];
      for (const [i, item] of c.b.entries()) {
        const e = buildEmail(c, item);
        if (isRes(e)) return { ...e, body: { ...e.body, message: `emails[${i}]: ${e.body.message}` } };
        built.push(e);
      }
      for (const e of built) {
        c.sim.put("emails", e);
        deliver(c.sim, e);
      }
      return ok({ data: built.map((e) => ({ id: e.id })) });
    },
  ],
  ["GET", "/emails", (c) => page(c, Object.values(c.sim.table("emails")).reverse())],
  [
    "GET",
    "/emails/:id",
    (c, p) => {
      const e = c.sim.get("emails", p.id);
      return e ? ok(e) : notFound("Email");
    },
  ],
  [
    "PATCH",
    "/emails/:id",
    (c, p) => {
      const e = c.sim.get("emails", p.id);
      if (!e) return notFound("Email");
      if (e.last_event !== "scheduled") return invalid("Only scheduled emails can be updated.");
      const t = Date.parse(String(c.b.scheduled_at ?? ""));
      if (Number.isNaN(t) || t <= c.sim.clock) return invalid("The `scheduled_at` date must be a future ISO 8601 date.");
      e.scheduled_at = new Date(t).toISOString();
      return ok({ object: "email", id: e.id });
    },
  ],
  [
    "POST",
    "/emails/:id/cancel",
    (c, p) => {
      const e = c.sim.get("emails", p.id);
      if (!e) return notFound("Email");
      if (e.last_event !== "scheduled") return invalid("Only scheduled emails can be canceled.");
      e.last_event = "canceled";
      return ok({ object: "email", id: e.id });
    },
  ],

  // Domains
  [
    "POST",
    "/domains",
    (c) => {
      const name = String(c.b.name ?? "").toLowerCase();
      if (!name) return fail(422, "missing_required_field", "Missing `name` field.");
      if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(name)) return invalid("Invalid `name` field. It must be a valid domain name.");
      if (Object.values(c.sim.table("domains")).some((d) => d.name === name)) return fail(403, "validation_error", `The ${name} domain has been registered already.`);
      const d = c.sim.put("domains", {
        object: "domain",
        id: uuid(c.sim),
        name,
        status: "not_started",
        created_at: stamp(c.sim.clock),
        region: c.b.region ?? "us-east-1",
        records: [
          { record: "SPF", name: "send", type: "MX", ttl: "Auto", status: "not_started", value: "feedback-smtp.us-east-1.amazonses.com", priority: 10 },
          { record: "SPF", name: "send", type: "TXT", ttl: "Auto", status: "not_started", value: '"v=spf1 include:amazonses.com ~all"' },
          { record: "DKIM", name: "resend._domainkey", type: "TXT", ttl: "Auto", status: "not_started", value: `p=${createHash("sha256").update(name).digest("base64")}` },
        ],
      });
      return ok(d, 201);
    },
  ],
  ["GET", "/domains", (c) => page(c, Object.values(c.sim.table("domains")).reverse().map(({ records: _r, ...d }) => d))],
  [
    "GET",
    "/domains/:id",
    (c, p) => {
      const d = c.sim.get("domains", p.id);
      return d ? ok(d) : notFound("Domain");
    },
  ],
  [
    "POST",
    "/domains/:id/verify",
    (c, p) => {
      const d = c.sim.get("domains", p.id);
      if (!d) return notFound("Domain");
      // DNS always checks out here; a real domain takes minutes to verify.
      d.status = "verified";
      for (const r of d.records) r.status = "verified";
      event(c.sim, "domain.updated", { id: d.id, name: d.name, status: d.status });
      return ok({ object: "domain", id: d.id });
    },
  ],
  [
    "DELETE",
    "/domains/:id",
    (c, p) => {
      if (!c.sim.get("domains", p.id)) return notFound("Domain");
      delete c.sim.table("domains")[p.id];
      return ok({ object: "domain", id: p.id, deleted: true });
    },
  ],

  // Contacts
  [
    "POST",
    "/contacts",
    (c) => {
      const email = String(c.b.email ?? "").toLowerCase();
      if (!email) return fail(422, "missing_required_field", "Missing `email` field.");
      if (!EMAIL_RE.test(email)) return invalid("Invalid `email` field.");
      if (Object.values(c.sim.table("contacts")).some((x) => x.email === email)) return fail(409, "conflict", "Contact already exists.");
      const x = c.sim.put("contacts", { object: "contact", id: uuid(c.sim), email, first_name: c.b.first_name ?? null, last_name: c.b.last_name ?? null, created_at: stamp(c.sim.clock), unsubscribed: c.b.unsubscribed === true, properties: c.b.properties ?? {} });
      event(c.sim, "contact.created", { id: x.id, email });
      return ok({ object: "contact", id: x.id }, 201);
    },
  ],
  ["GET", "/contacts", (c) => page(c, Object.values(c.sim.table("contacts")).reverse())],
  [
    "GET",
    "/contacts/:ref",
    (c, p) => {
      const x = contact(c, p.ref);
      return x ? ok(x) : notFound("Contact");
    },
  ],
  [
    "PATCH",
    "/contacts/:ref",
    (c, p) => {
      const x = contact(c, p.ref);
      if (!x) return notFound("Contact");
      for (const k of ["first_name", "last_name", "unsubscribed", "properties"]) if (c.b[k] !== undefined) x[k] = c.b[k];
      event(c.sim, "contact.updated", { id: x.id, email: x.email, unsubscribed: x.unsubscribed });
      return ok({ object: "contact", id: x.id });
    },
  ],
  [
    "DELETE",
    "/contacts/:ref",
    (c, p) => {
      const x = contact(c, p.ref);
      if (!x) return notFound("Contact");
      delete c.sim.table("contacts")[x.id];
      event(c.sim, "contact.deleted", { id: x.id, email: x.email });
      return ok({ object: "contact", contact: x.id, deleted: true });
    },
  ],
];

function auth(req: Req): Res | undefined {
  const h = String(req.headers.authorization ?? "");
  if (!h) return fail(401, "missing_api_key", "Missing API key in the authorization header. Include the following header Authorization: Bearer YOUR_API_KEY in the request.");
  if (!/^Bearer re_\w+/.test(h)) return fail(403, "invalid_api_key", "API key is invalid");
  return undefined;
}

export const resend: Vendor = {
  name: "resend",
  title: "Resend",
  defaultPort: 4014,
  connect: (url) => `new Resend("re_understudy", { baseUrl: "${url}" })`,
  parseBody(raw) {
    return raw ? JSON.parse(raw) : {};
  },
  async handle(req, sim) {
    const denied = auth(req);
    if (denied) return denied;
    const c: C = { req, sim, b: req.body ?? {}, q: req.query };
    const key = req.method === "POST" ? String(req.headers["idempotency-key"] ?? "") : "";
    const idem = (sim.extra.idempotency ??= {}) as Record<string, { body: string; res: Res }>;
    const bodyKey = `${req.path}:${JSON.stringify(c.b)}`;
    if (key && idem[key]) {
      if (idem[key].body !== bodyKey) return fail(409, "invalid_idempotent_request", "Same idempotency key used with a different request payload. Change your idempotency key or payload.");
      return structuredClone(idem[key].res);
    }
    const res = (await dispatch(routes, req.method, req.path, c)) ?? fail(404, "not_found", "The requested endpoint does not exist.");
    if (key && res.status < 500) idem[key] = { body: bodyKey, res: structuredClone(res) };
    return res;
  },
  pageParam: { name: "limit", default: 20 },
  rateLimit: { requests: 2, perMs: 1000, status: 429, note: "Resend's default, 2 requests per second" },
  rejected(status) {
    if (status === 401) return fail(403, "invalid_api_key", "API key is invalid");
    if (status === 429) return fail(429, "rate_limit_exceeded", "Too many requests. You can only make 2 requests per second. See rate limit response headers for more information.");
    return fail(status, "application_error", "Something went wrong while processing your request.");
  },
  scenarios: {
    empty: { description: "No domains, contacts or emails. Send from onboarding@resend.dev, or add and verify a domain first.", load() {} },
    newsletter: {
      description: "Harbor Labs' newsletter: a verified sending domain, 3 contacts (one unsubscribed), 2 sent emails and one scheduled for tomorrow.",
      async load(sim) {
        const call = async (method: string, path: string, body: Json = {}) => (await resend.handle({ method, path, query: new URLSearchParams(), headers: { authorization: "Bearer re_scenario" }, body }, sim)).body;
        const d = await call("POST", "/domains", { name: "mail.harborlabs.example" });
        await call("POST", `/domains/${d.id}/verify`);
        await call("POST", "/contacts", { email: "ada@example.com", first_name: "Ada" });
        await call("POST", "/contacts", { email: "ben@example.com", first_name: "Ben" });
        await call("POST", "/contacts", { email: "cleo@example.com", first_name: "Cleo", unsubscribed: true });
        sim.clock += 3_600_000;
        await call("POST", "/emails", { from: "Harbor Labs <news@mail.harborlabs.example>", to: ["ada@example.com", "ben@example.com"], subject: "January product update", html: "<p>Export is 3x faster.</p>" });
        await call("POST", "/emails", { from: "Harbor Labs <news@mail.harborlabs.example>", to: "bounced@resend.dev", subject: "Welcome", text: "Welcome aboard." });
        await call("POST", "/emails", { from: "Harbor Labs <news@mail.harborlabs.example>", to: "ada@example.com", subject: "Your trial ends soon", text: "Two days left.", scheduled_at: new Date(sim.clock + 86_400_000).toISOString() });
      },
    },
  },
  async onAdvance(sim, _from, to) {
    // Send scheduled emails whose time has come, in order, at their scheduled time.
    const due = Object.values(sim.table("emails"))
      .filter((e) => e.last_event === "scheduled" && Date.parse(e.scheduled_at) <= to)
      .sort((a, b) => Date.parse(a.scheduled_at) - Date.parse(b.scheduled_at));
    for (const e of due) {
      sim.clock = Date.parse(e.scheduled_at);
      deliver(sim, e);
    }
    sim.clock = to;
  },
};
