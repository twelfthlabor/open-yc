// A local, stateful stand-in for Lob's Print & Mail and Address Verification APIs (v1): addresses,
// postcards, letters and US verifications, written from Lob's public reference. Unlike Lob's test
// mode, mail here moves through USPS tracking as the simulated clock advances (Mailed, In Transit,
// In Local Area, Processed for Delivery, Delivered), with the matching webhook events.
import { createHash } from "node:crypto";
import { decodeForm } from "../core/form.ts";
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

type C = { req: Req; sim: Sim; b: Json; q: URLSearchParams };
type Obj = Record<string, Json>;

const DAY = 864e5;
const iso = (ms: number) => new Date(ms).toISOString();
const day = (ms: number) => iso(ms).slice(0, 10);
const fail = (status: number, message: string, code = "invalid"): Res => ({ status, body: { error: { message, status_code: status, code } } });
const notFound = (what: string) => fail(404, `${what} not found`, "not_found");
const isRes = (x: Obj | Res): x is Res => "status" in x && "body" in x;
/** Lob ids are a prefix and 16 lowercase hex characters (the SDK checks the shape). */
const lobId = (sim: Sim, prefix: string) => `${prefix}_${createHash("sha1").update(`${sim.seed}:${prefix}:${sim.next(`lob:${prefix}`)}`).digest("hex").slice(0, 16)}`;
const deliveries = (sim: Sim) => sim.forwards.map((url) => ({ url, headers: () => ({}) }));

const ADDRESS_FIELDS = ["name", "company", "email", "phone", "address_line1", "address_line2", "address_city", "address_state", "address_zip", "address_country", "description", "metadata"];
const STATES = new Set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR".split(" "));
const POSTCARD_SIZES = ["4x6", "6x9", "6x11"];
const PREFIX = { postcard: "psc", letter: "ltr" };
/** USPS milestones after the send date, in days, for First Class mail. */
const TRACKING = [
  { name: "Mailed", type: "mailed", after: 0.5 },
  { name: "In Transit", type: "in_transit", after: 1 },
  { name: "In Local Area", type: "in_local_area", after: 3 },
  { name: "Processed for Delivery", type: "processed_for_delivery", after: 4 },
  { name: "Delivered", type: "delivered", after: 5 },
];

// ---------- addresses ----------

function validateAddress(a: Obj): string | undefined {
  const country = String(a.address_country ?? "US").toUpperCase();
  if (!a.name && !a.company) return "name or company is required";
  if (!a.address_line1) return "address_line1 is required";
  if (String(a.address_line1).length > 64) return "address_line1 must be less than or equal to 64 characters long";
  if (country === "US") {
    if (!a.address_zip && !(a.address_city && a.address_state)) return "address_zip or address_city and address_state is required";
    if (a.address_state && !STATES.has(String(a.address_state).toUpperCase())) return "address_state must be a 2 letter state short-name code";
    if (a.address_zip && !/^\d{5}(-\d{4})?$/.test(String(a.address_zip))) return "address_zip must be in a valid zip or zip+4 format";
  } else if (!a.address_city) return "address_city is required";
  if (a.metadata && (typeof a.metadata !== "object" || Object.keys(a.metadata).length > 20)) return "metadata must be an object with at most 20 keys";
  return undefined;
}

const saveAddress = (sim: Sim, a: Obj) => sim.put("addresses", { ...Object.fromEntries(ADDRESS_FIELDS.map((k) => [k, a[k]])), id: lobId(sim, "adr"), created: sim.clock, modified: sim.clock });

function addressOut(a: Obj) {
  return { id: a.id, ...Object.fromEntries(ADDRESS_FIELDS.map((k) => [k, a[k] ?? (k === "metadata" ? {} : null)])), address_country: a.address_country ?? "UNITED STATES", recipient_moved: false, date_created: iso(a.created), date_modified: iso(a.modified), object: "address" };
}

/** An address reference: an adr_ id, or an inline address (saved as a new address, as Lob does). */
function addressFrom(c: C, ref: Json, field: string): Obj | Res {
  if (typeof ref === "string") return c.sim.get("addresses", ref) ?? fail(422, `${field} is not a valid address id`);
  if (!ref || typeof ref !== "object") return fail(422, `${field} is required`);
  const bad = validateAddress(ref);
  return bad ? fail(422, `${field}.${bad}`) : saveAddress(c.sim, ref);
}

// ---------- mail ----------

function mailOut(m: Obj, sim: Sim) {
  const sent = Date.parse(m.send_date);
  const tracking = m.canceled
    ? []
    : TRACKING.filter((t) => sim.clock >= sent + t.after * DAY).map((t, i) => {
        const at = iso(sent + t.after * DAY);
        return { id: `evnt_${createHash("sha1").update(`${m.id}:${i}`).digest("hex").slice(0, 15)}`, type: m.extra_service ? "certified" : "normal", name: t.name, location: t.type === "delivered" ? m.to.address_zip : "94107", time: at, date_created: at, date_modified: at, object: "tracking_event" };
      });
  const query = `?version=v1&expires=${Math.floor((sim.clock + 30 * DAY) / 1000)}&signature=understudy`;
  const url = `https://lob-assets.com/${m.kind}s/${m.id}.pdf${query}`;
  const thumb = (size: string) => `https://lob-assets.com/${m.kind}s/${m.id}_thumb_${size}_1.png${query}`;
  return {
    id: m.id,
    description: m.description ?? null,
    metadata: m.metadata ?? {},
    to: addressOut(m.to),
    from: m.from ? addressOut(m.from) : null,
    ...(m.kind === "postcard" ? { size: m.size } : { color: m.color, double_sided: m.double_sided, address_placement: m.address_placement, extra_service: m.extra_service ?? null, return_envelope: false }),
    mail_type: m.mail_type,
    use_type: m.use_type,
    url,
    carrier: "USPS",
    tracking_number: m.extra_service ? `9407${createHash("sha1").update(m.id).digest("hex").replace(/\D/g, "").padEnd(18, "0").slice(0, 18)}` : null,
    tracking_events: tracking,
    thumbnails: [{ small: thumb("small"), medium: thumb("medium"), large: thumb("large") }],
    expected_delivery_date: day(sent + (m.mail_type === "usps_standard" ? 10 : 5) * DAY),
    send_date: m.send_date,
    date_created: iso(m.created),
    date_modified: iso(m.modified),
    ...(m.canceled ? { deleted: true } : {}),
    object: m.kind,
  };
}

function createMail(kind: "postcard" | "letter") {
  return (c: C): Res => {
    const b = c.b ?? {};
    // Idempotency-Key (header or query) returns the first piece instead of mailing twice.
    const key = String(c.req.headers["idempotency-key"] ?? c.q.get("idempotency_key") ?? "");
    const prior = key ? c.sim.get("idem", `${kind}:${key}`) : undefined;
    if (prior) return { status: 200, body: mailOut(c.sim.get("mail", prior.mail), c.sim) };
    if (kind === "postcard") {
      if (!b.front || !b.back) return fail(422, `${b.front ? "back" : "front"} is required`);
      if (b.size && !POSTCARD_SIZES.includes(b.size)) return fail(422, `size must be one of [${POSTCARD_SIZES.join(", ")}]`);
    } else {
      if (!b.file) return fail(422, "file is required");
      if (b.color === undefined) return fail(422, "color is required");
      if (b.from === undefined) return fail(422, "from is required");
      if (b.extra_service && !["certified", "certified_return_receipt", "registered"].includes(b.extra_service)) return fail(422, "extra_service must be one of [certified, certified_return_receipt, registered]");
    }
    if (b.mail_type && !["usps_first_class", "usps_standard"].includes(b.mail_type)) return fail(422, "mail_type must be one of [usps_first_class, usps_standard]");
    if (!["marketing", "operational"].includes(b.use_type)) return fail(422, "use_type must be one of [marketing, operational]");
    // Default send date: Lob holds new mail for a 5-minute cancellation window.
    const send = b.send_date ? Date.parse(b.send_date) : c.sim.clock + 5 * 60_000;
    if (Number.isNaN(send)) return fail(422, "send_date must be a valid ISO 8601 date");
    if (send > c.sim.clock + 180 * DAY) return fail(422, "send_date must be less than 180 days in the future");
    const to = addressFrom(c, b.to, "to");
    if (isRes(to)) return to;
    const from = b.from === undefined ? undefined : addressFrom(c, b.from, "from");
    if (from && isRes(from)) return from;
    const m = c.sim.put("mail", {
      id: lobId(c.sim, PREFIX[kind]),
      kind,
      to,
      from,
      description: b.description,
      metadata: b.metadata,
      size: b.size ?? "4x6",
      color: b.color === true || b.color === "true",
      double_sided: b.double_sided === undefined || b.double_sided === true || b.double_sided === "true",
      address_placement: b.address_placement ?? "top_first_page",
      extra_service: b.extra_service,
      mail_type: b.mail_type ?? "usps_first_class",
      use_type: b.use_type,
      send_date: iso(Math.max(send, c.sim.clock)),
      reported: 0,
      created: c.sim.clock,
      modified: c.sim.clock,
    });
    if (key) c.sim.put("idem", { id: `${kind}:${key}`, mail: m.id });
    c.sim.emit(`${kind}.created`, { event_type: { id: `${kind}.created` }, body: mailOut(m, c.sim) }, deliveries(c.sim));
    return { status: 200, body: mailOut(m, c.sim) };
  };
}

function listOf(c: C, rows: Obj[], out: (r: Obj) => Obj, path: string): Res {
  const limit = Math.min(Number(c.q.get("limit") ?? 10) || 10, 100);
  const after = c.q.get("after");
  const sorted = [...rows].sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
  const start = after ? sorted.findIndex((r) => r.id === Buffer.from(after, "base64url").toString()) + 1 : 0;
  const page = sorted.slice(start, start + limit);
  const more = start + limit < sorted.length;
  return { status: 200, body: { data: page.map(out), object: "list", next_url: more ? `${path}?limit=${limit}&after=${Buffer.from(page.at(-1)!.id).toString("base64url")}` : null, previous_url: null, count: page.length, total_count: sorted.length } };
}

/** Metadata filters arrive as metadata[key]=value or, from the SDK, as one JSON object in metadata=. */
function metadataMatch(c: C, r: Obj) {
  const want: Record<string, string> = {};
  for (const [k, v] of c.q.entries()) if (k.startsWith("metadata[")) want[k.slice(9, -1)] = v;
  const json = c.q.get("metadata");
  if (json) {
    try {
      Object.assign(want, JSON.parse(json));
    } catch {
      return false;
    }
  }
  return Object.entries(want).every(([k, v]) => String(r.metadata?.[k]) === String(v));
}

function mailRoutes(kind: "postcard" | "letter"): Route<C>[] {
  const path = `/v1/${kind}s`;
  return [
    ["POST", path, createMail(kind)],
    ["GET", path, (c) => listOf(c, Object.values(c.sim.table("mail")).filter((m) => m.kind === kind && !m.canceled && metadataMatch(c, m)), (m) => mailOut(m, c.sim), path)],
    [
      "GET",
      `${path}/:id`,
      (c, p) => {
        const m = c.sim.get("mail", p.id);
        return m?.kind === kind ? { status: 200, body: mailOut(m, c.sim) } : notFound(kind);
      },
    ],
    [
      "DELETE",
      `${path}/:id`,
      (c, p) => {
        const m = c.sim.get("mail", p.id);
        if (!m || m.kind !== kind) return notFound(kind);
        if (m.canceled) return fail(422, `${kind} has already been canceled`);
        if (c.sim.clock >= Date.parse(m.send_date)) return fail(422, `${kind} can no longer be canceled, it has already been sent to production`, "cancellation_not_allowed");
        m.canceled = true;
        m.modified = c.sim.clock;
        c.sim.emit(`${kind}.deleted`, { event_type: { id: `${kind}.deleted` }, body: { id: m.id, deleted: true } }, deliveries(c.sim));
        return { status: 200, body: { id: m.id, deleted: true } };
      },
    ],
  ];
}

// ---------- verification ----------

/** Lob's test-key keywords: a primary_line of "deliverable", "undeliverable" and so on picks the result. */
const KEYWORDS = ["deliverable", "deliverable_unnecessary_unit", "deliverable_incorrect_unit", "deliverable_missing_unit", "undeliverable"];
const SUFFIX: Record<string, string> = { street: "ST", st: "ST", avenue: "AVE", ave: "AVE", road: "RD", rd: "RD", drive: "DR", dr: "DR", boulevard: "BLVD", blvd: "BLVD", lane: "LN", ln: "LN", way: "WAY", court: "CT", ct: "CT", place: "PL", pl: "PL" };

function verify(c: C): Res {
  const b = c.b ?? {};
  const line = String(b.primary_line ?? b.address ?? "").trim();
  if (!line) return fail(422, "primary_line is required or address is required");
  if (!b.address && !b.zip_code && !(b.city && b.state)) return fail(422, "zip_code is required or both city and state are required");
  // shortcut: outside the test keywords, any "number street suffix" line counts as deliverable; there is no USPS database here.
  const m = /^(\d+)\s+(.*?)\s+([a-z]+)\.?$/i.exec(line);
  const suffix = m ? SUFFIX[m[3].toLowerCase()] : undefined;
  const deliverability = KEYWORDS.includes(line.toLowerCase()) ? line.toLowerCase() : m && suffix ? "deliverable" : "undeliverable";
  const ok = deliverability.startsWith("deliverable");
  const zip = String(b.zip_code ?? "94107").slice(0, 5);
  const primary = m && suffix ? `${m[1]} ${m[2].toUpperCase()} ${suffix}` : line.toUpperCase();
  const city = String(b.city ?? "SAN FRANCISCO").toUpperCase();
  const state = String(b.state ?? "CA").toUpperCase();
  const plus4 = createHash("sha1").update(primary + zip).digest("hex").replace(/\D/g, "").padEnd(4, "0").slice(0, 4);
  return {
    status: 200,
    body: {
      id: lobId(c.sim, "us_ver"),
      recipient: b.recipient ? String(b.recipient).toUpperCase() : null,
      primary_line: primary,
      secondary_line: b.secondary_line ? String(b.secondary_line).toUpperCase() : "",
      urbanization: "",
      last_line: ok ? `${city} ${state} ${zip}-${plus4}` : `${city} ${state} ${zip}`,
      deliverability,
      components: { primary_number: m?.[1] ?? "", street_predirection: "", street_name: m ? m[2].toUpperCase() : "", street_suffix: suffix ?? "", street_postdirection: "", secondary_designator: "", secondary_number: "", pmb_designator: "", pmb_number: "", extra_secondary_designator: "", extra_secondary_number: "", city, state, zip_code: zip, zip_code_plus_4: ok ? plus4 : "", zip_code_type: "standard", delivery_point_barcode: ok ? `${zip}${plus4}00` : "", address_type: "residential", record_type: "street", default_building_address: false, county: "", county_fips: "", carrier_route: "C000", carrier_route_type: "city_delivery" },
      deliverability_analysis: { dpv_confirmation: !ok ? "N" : deliverability === "deliverable_missing_unit" ? "D" : "Y", dpv_cmra: "N", dpv_vacant: "N", dpv_active: ok ? "Y" : "N", dpv_inactive_reason: "", dpv_throwback: "N", dpv_non_delivery_day_flag: "N", dpv_non_delivery_day_values: "", dpv_no_secure_location: "N", dpv_door_not_accessible: "N", dpv_footnotes: ok ? ["AA", "BB"] : ["AA", "M1"], ews_match: false, lacs_indicator: "", lacs_return_code: "", suite_return_code: "" },
      lob_confidence_score: { score: ok ? 100 : 0, level: ok ? "high" : "low" },
      object: "us_verification",
    },
  };
}

// ---------- routes ----------

const routes: Route<C>[] = [
  [
    "POST",
    "/v1/addresses",
    (c) => {
      const bad = validateAddress(c.b ?? {});
      return bad ? fail(422, bad) : { status: 200, body: addressOut(saveAddress(c.sim, c.b)) };
    },
  ],
  ["GET", "/v1/addresses", (c) => listOf(c, Object.values(c.sim.table("addresses")).filter((a) => metadataMatch(c, a)), addressOut, "/v1/addresses")],
  [
    "GET",
    "/v1/addresses/:id",
    (c, p) => {
      const a = c.sim.get("addresses", p.id);
      return a ? { status: 200, body: addressOut(a) } : notFound("address");
    },
  ],
  [
    "DELETE",
    "/v1/addresses/:id",
    (c, p) => {
      if (!c.sim.get("addresses", p.id)) return notFound("address");
      delete c.sim.table("addresses")[p.id];
      return { status: 200, body: { id: p.id, deleted: true } };
    },
  ],
  ...mailRoutes("postcard"),
  ...mailRoutes("letter"),
  ["POST", "/v1/us_verifications", verify],
];

// ---------- clock ----------

/** Emit each tracking milestone once, when the clock passes it. */
function onAdvance(sim: Sim) {
  for (const m of Object.values(sim.table("mail"))) {
    if (m.canceled) continue;
    const sent = Date.parse(m.send_date);
    const due = TRACKING.filter((t) => sim.clock >= sent + t.after * DAY).length;
    for (let i = m.reported; i < due; i++) sim.emit(`${m.kind}.${TRACKING[i].type}`, { event_type: { id: `${m.kind}.${TRACKING[i].type}` }, body: mailOut(m, sim) }, deliveries(sim));
    m.reported = due;
  }
}

export const lob: Vendor = {
  name: "lob",
  title: "Lob",
  defaultPort: 4027,
  connect: (url) => `new PostcardsApi(new Configuration({ username: "test_understudy", basePath: "${url}/v1" }))`,
  parseBody(raw, type) {
    if (!raw) return {};
    return type.includes("json") ? JSON.parse(raw) : decodeForm(raw);
  },
  async handle(req, sim) {
    const auth = String(req.headers.authorization ?? "");
    const key = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString().split(":")[0] : "";
    if (!/^(test|live)_\w+$/.test(key)) return fail(401, "Your API key is not valid. Please sign up on lob.com to get a valid api key.", "unauthorized");
    return (await dispatch(routes, req.method, req.path, { req, sim, b: req.body, q: req.query })) ?? notFound("route");
  },
  onAdvance,
  pageParam: { name: "limit", default: 10 },
  rateLimit: { requests: 150, perMs: 5000, status: 429, note: "Lob's limit of 150 requests per 5 seconds" },
  rejected(status) {
    if (status === 401) return fail(401, "Your API key is not valid. Please sign up on lob.com to get a valid api key.", "unauthorized");
    if (status === 429) return { ...fail(429, "Rate limit exceeded. Please wait 5 seconds and try your request again.", "rate_limit_exceeded"), headers: { "retry-after": "5" } };
    return fail(status, "An internal server error occurred.", "internal_server_error");
  },
  scenarios: {
    empty: { description: "No saved addresses or mail.", load() {} },
    mailroom: {
      description: "Harbor Coffee's Lob account: a saved return address, two customer addresses, and a thank-you postcard that reaches the mail stream today (delivered 5 days later on the clock).",
      load(sim) {
        const home = saveAddress(sim, { name: "Harbor Coffee", address_line1: "185 Berry St", address_city: "San Francisco", address_state: "CA", address_zip: "94107", description: "Return address" });
        sim.clock += 1000;
        const ada = saveAddress(sim, { name: "Ada Park", address_line1: "210 King St", address_city: "San Francisco", address_state: "CA", address_zip: "94107", metadata: { customer: "cus_ada" } });
        sim.clock += 1000;
        saveAddress(sim, { name: "Ben Ortiz", address_line1: "88 Pine Ave", address_city: "Portland", address_state: "OR", address_zip: "97204", metadata: { customer: "cus_ben" } });
        sim.put("mail", { id: lobId(sim, "psc"), kind: "postcard", to: ada, from: home, description: "Thank-you card", metadata: { campaign: "thanks" }, size: "4x6", mail_type: "usps_first_class", use_type: "marketing", send_date: iso(sim.clock), reported: 0, created: sim.clock, modified: sim.clock });
      },
    },
  },
};
