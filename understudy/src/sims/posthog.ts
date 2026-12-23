// A local, stateful stand-in for PostHog: event capture, person properties, feature flag
// evaluation and the parts of the private API agents use to read events and manage flags.
// Written from PostHog's public docs. Flags use PostHog's own rollout hashing (SHA-1 of
// "<flag key>.<distinct id><salt>"), so a user lands in the same bucket here as in PostHog.
// Point posthog-node at it with new PostHog(POSTHOG_PROJECT_TOKEN, { host: "<base>" }).
import { createHash } from "node:crypto";
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

/** The project token (public, write-only) every scenario uses. */
export const POSTHOG_PROJECT_TOKEN = "phc_understudyProjectToken0000000000000000";

type C = { req: Req; sim: Sim; b: Json; q: URLSearchParams };

const ok = (body: Json, status = 200): Res => ({ status, body });
const fail = (status: number, type: string, code: string, detail: string, attr: string | null = null): Res => ({ status, body: { type, code, detail, attr } });
const badKey = () => fail(401, "authentication_error", "invalid_api_key", "Project API key invalid. You can find your project API key in PostHog project settings.");
const notFound = () => fail(404, "invalid_request", "not_found", "Not found.");

function uuid(sim: Sim) {
  const h = createHash("sha1").update(`${sim.seed}:posthog:${sim.next("uuid")}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-7${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// ---------- flag evaluation ----------

const LONG_SCALE = 0xfffffffffffffff;

/** PostHog's bucketing: a stable number in [0, 1) per flag, user and salt. */
function bucket(key: string, distinctId: string, salt = "") {
  const h = createHash("sha1").update(`${key}.${distinctId}${salt}`).digest("hex");
  return Number.parseInt(h.slice(0, 15), 16) / LONG_SCALE;
}

function propMatches(p: Json, props: Json): boolean {
  const v = props[p.key];
  const has = v !== null && v !== undefined;
  const want = p.value;
  const list = Array.isArray(want) ? want.map(String) : [String(want)];
  const text = String(v).toLowerCase();
  switch (p.operator ?? "exact") {
    case "exact":
      return has && list.includes(String(v));
    case "is_not":
      return !has || !list.includes(String(v));
    case "icontains":
      return has && text.includes(String(want).toLowerCase());
    case "not_icontains":
      return !has || !text.includes(String(want).toLowerCase());
    case "regex":
      return has && new RegExp(String(want)).test(String(v));
    case "not_regex":
      return !has || !new RegExp(String(want)).test(String(v));
    case "gt":
      return has && Number(v) > Number(want);
    case "gte":
      return has && Number(v) >= Number(want);
    case "lt":
      return has && Number(v) < Number(want);
    case "lte":
      return has && Number(v) <= Number(want);
    case "is_set":
      return has;
    case "is_not_set":
      return !has;
    default:
      return false;
  }
}

/** Evaluate one flag the way PostHog does: the first matching condition group decides. */
function evaluate(flag: Json, distinctId: string, props: Json): { enabled: boolean; variant: string | null; reason: Json } {
  if (!flag.active) return { enabled: false, variant: null, reason: { code: "disabled", description: "Flag is disabled", condition_index: null } };
  const groups: Json[] = flag.filters?.groups?.length ? flag.filters.groups : [{ properties: [], rollout_percentage: 100 }];
  for (const [i, g] of groups.entries()) {
    if (!(g.properties ?? []).every((p: Json) => propMatches(p, props))) continue;
    if (bucket(flag.key, distinctId) > (g.rollout_percentage ?? 100) / 100) {
      return { enabled: false, variant: null, reason: { code: "out_of_rollout_bound", description: `Out of rollout bound for condition set ${i + 1}`, condition_index: i } };
    }
    const variants: Json[] = flag.filters?.multivariate?.variants ?? [];
    let variant: string | null = null;
    if (g.variant && variants.some((v) => v.key === g.variant)) variant = g.variant;
    else if (variants.length) {
      const hash = bucket(flag.key, distinctId, "variant");
      let start = 0;
      for (const v of variants) {
        const end = start + v.rollout_percentage / 100;
        if (hash >= start && hash < end) {
          variant = v.key;
          break;
        }
        start = end;
      }
    }
    return { enabled: true, variant, reason: { code: "condition_match", description: `Matched condition set ${i + 1}`, condition_index: i } };
  }
  return { enabled: false, variant: null, reason: { code: "no_condition_match", description: "No matching condition set", condition_index: null } };
}

// ---------- people and events ----------

const person = (sim: Sim, distinctId: string) => Object.values(sim.table("persons")).find((p) => p.distinct_ids.includes(distinctId));

function upsertPerson(sim: Sim, distinctId: string, set: Json = {}, setOnce: Json = {}) {
  const p = person(sim, distinctId) ?? sim.put("persons", { id: uuid(sim), distinct_ids: [distinctId], properties: {}, created_at: new Date(sim.clock).toISOString() });
  for (const [k, v] of Object.entries(setOnce ?? {})) if (!(k in p.properties)) p.properties[k] = v;
  Object.assign(p.properties, set ?? {});
  return p;
}

/** Store one event and apply its person updates. Returns an error message, or undefined. */
function ingest(sim: Sim, e: Json): string | undefined {
  if (!e || typeof e !== "object") return "Each event must be an object.";
  if (!e.event) return "Missing event name.";
  const raw = e.distinct_id ?? e.properties?.distinct_id ?? e.$distinct_id;
  if (raw === undefined || raw === null || raw === "") return "Missing distinct_id.";
  const id = String(raw);
  const props = e.properties ?? {};
  const set = props.$set ?? e.$set;
  const setOnce = props.$set_once ?? e.$set_once;
  if (e.event === "$create_alias" && props.alias) {
    const p = upsertPerson(sim, id);
    if (!p.distinct_ids.includes(String(props.alias))) p.distinct_ids.push(String(props.alias));
  } else {
    const p = upsertPerson(sim, id, set, setOnce);
    // $identify merges the anonymous person into the identified one.
    const anon = e.event === "$identify" && props.$anon_distinct_id ? person(sim, String(props.$anon_distinct_id)) : undefined;
    if (anon && anon !== p) {
      p.distinct_ids.push(...anon.distinct_ids.filter((d: string) => !p.distinct_ids.includes(d)));
      p.properties = { ...anon.properties, ...p.properties };
      delete sim.table("persons")[anon.id];
    }
  }
  sim.put("captured", { id: e.uuid ?? uuid(sim), event: String(e.event), distinct_id: id, properties: props, timestamp: e.timestamp ?? new Date(sim.clock).toISOString() });
  return undefined;
}

const project = (sim: Sim) => Object.values(sim.table("projects"))[0];

// ---------- private API ----------

const flagOut = (f: Json) => ({ id: f.id, key: f.key, name: f.name, active: f.active, deleted: f.deleted, filters: f.filters, rollout_percentage: f.filters?.groups?.[0]?.rollout_percentage ?? null, version: f.version, created_at: f.created_at });

function guard(c: C, pid: string): Res | undefined {
  const h = String(c.req.headers.authorization ?? "");
  if (!h) return fail(401, "authentication_error", "not_authenticated", "Authentication credentials were not provided.");
  if (!/^Bearer phx_\w+/.test(h)) return fail(401, "authentication_error", "authentication_failed", "Personal API key found in request Authorization header is invalid.");
  if (pid !== "@current" && pid !== String(project(c.sim).id)) return notFound();
  return undefined;
}

function badFilters(filters: Json): Res | undefined {
  for (const g of filters?.groups ?? []) {
    const r = g.rollout_percentage;
    if (r !== undefined && r !== null && !(typeof r === "number" && r >= 0 && r <= 100)) return fail(400, "validation_error", "invalid_input", "Rollout percentage must be between 0 and 100.", "filters");
  }
  const variants: Json[] | undefined = filters?.multivariate?.variants;
  if (variants && Math.round(variants.reduce((s, v) => s + v.rollout_percentage, 0)) !== 100) return fail(400, "validation_error", "invalid_input", "Invalid variant definitions: Variant rollout percentages must sum to 100.", "filters");
  return undefined;
}

const routes: Route<C>[] = [
  // Ingestion and evaluation (project token)
  [
    "POST",
    "/batch",
    (c) => {
      if (c.b.api_key !== project(c.sim).api_token) return badKey();
      if (!Array.isArray(c.b.batch)) return fail(400, "validation_error", "invalid_payload", "Malformed request data: batch must be a list of events.");
      for (const e of c.b.batch) {
        const bad = ingest(c.sim, e);
        if (bad) return fail(400, "validation_error", "invalid_payload", bad);
      }
      return ok({ status: 1 });
    },
  ],
  [
    "POST",
    "/i/v0/e",
    (c) => {
      if ((c.b.api_key ?? c.b.token) !== project(c.sim).api_token) return badKey();
      const bad = ingest(c.sim, c.b);
      return bad ? fail(400, "validation_error", "invalid_payload", bad) : ok({ status: 1 });
    },
  ],
  [
    // Capture V1, which posthog-node 6 uses: the project token in the Authorization header.
    "POST",
    "/i/v1/analytics/events",
    (c) => {
      if (String(c.req.headers.authorization ?? "") !== `Bearer ${project(c.sim).api_token}`) return badKey();
      if (!Array.isArray(c.b.batch)) return fail(400, "validation_error", "invalid_payload", "Malformed request data: batch must be a list of events.");
      const results: Record<string, Json> = {};
      for (const e of c.b.batch) {
        const bad = ingest(c.sim, e);
        if (bad && e?.uuid) results[e.uuid] = { result: "drop", details: bad };
      }
      return ok({ results });
    },
  ],
  [
    "POST",
    "/flags",
    (c) => {
      if ((c.b.token ?? c.b.api_key) !== project(c.sim).api_token) return badKey();
      const id = String(c.b.distinct_id ?? "");
      if (!id) return fail(400, "validation_error", "invalid_payload", "distinct_id is required.");
      const props = { ...(person(c.sim, id)?.properties ?? {}), ...(c.b.person_properties ?? {}) };
      const flags: Record<string, Json> = {};
      for (const f of Object.values(c.sim.table("feature_flags"))) {
        if (f.deleted) continue;
        const r = evaluate(f, id, props);
        const payload = f.filters?.payloads?.[r.variant ?? String(r.enabled)];
        flags[f.key] = { key: f.key, enabled: r.enabled, variant: r.variant ?? undefined, reason: r.reason, metadata: { id: f.id, version: f.version, payload: payload === undefined ? undefined : JSON.stringify(payload), description: f.name } };
      }
      return ok({ flags, errorsWhileComputingFlags: false, requestId: uuid(c.sim) });
    },
  ],

  // Private API (personal key)
  [
    "GET",
    "/api/projects/:pid/feature_flags",
    (c, p) => {
      const bad = guard(c, p.pid);
      if (bad) return bad;
      const rows = Object.values(c.sim.table("feature_flags")).filter((f) => !f.deleted).map(flagOut);
      return ok({ count: rows.length, next: null, previous: null, results: rows });
    },
  ],
  [
    "POST",
    "/api/projects/:pid/feature_flags",
    (c, p) => {
      const bad = guard(c, p.pid) ?? badFilters(c.b.filters);
      if (bad) return bad;
      if (!c.b.key || !/^[\w-]+$/.test(c.b.key)) return fail(400, "validation_error", "invalid_input", "Only letters, numbers, hyphens (-) & underscores (_) are allowed.", "key");
      if (Object.values(c.sim.table("feature_flags")).some((f) => f.key === c.b.key && !f.deleted)) return fail(400, "validation_error", "unique", "There is already a feature flag with this key.", "key");
      const f = c.sim.put("feature_flags", { id: c.sim.next("flag_id"), key: c.b.key, name: c.b.name ?? "", active: c.b.active !== false, deleted: false, version: 1, filters: c.b.filters ?? { groups: [{ properties: [], rollout_percentage: 0 }] }, created_at: new Date(c.sim.clock).toISOString() });
      c.sim.emit("feature_flag.created", flagOut(f));
      return ok(flagOut(f), 201);
    },
  ],
  [
    "GET",
    "/api/projects/:pid/feature_flags/:id",
    (c, p) => {
      const bad = guard(c, p.pid);
      if (bad) return bad;
      const f = c.sim.get("feature_flags", p.id);
      return f && !f.deleted ? ok(flagOut(f)) : notFound();
    },
  ],
  [
    "PATCH",
    "/api/projects/:pid/feature_flags/:id",
    (c, p) => {
      const bad = guard(c, p.pid) ?? badFilters(c.b.filters);
      if (bad) return bad;
      const f = c.sim.get("feature_flags", p.id);
      if (!f || f.deleted) return notFound();
      for (const k of ["name", "active", "filters", "deleted"]) if (k in c.b) f[k] = c.b[k];
      f.version += 1;
      c.sim.emit("feature_flag.updated", flagOut(f));
      return ok(flagOut(f));
    },
  ],
  [
    "GET",
    "/api/projects/:pid/persons",
    (c, p) => {
      const bad = guard(c, p.pid);
      if (bad) return bad;
      const want = c.q.get("distinct_id");
      const rows = Object.values(c.sim.table("persons")).filter((x) => !want || x.distinct_ids.includes(want));
      return ok({ next: null, previous: null, results: rows.map((x) => ({ id: x.id, uuid: x.id, distinct_ids: x.distinct_ids, properties: x.properties, created_at: x.created_at })) });
    },
  ],
  [
    "GET",
    "/api/projects/:pid/events",
    (c, p) => {
      const bad = guard(c, p.pid);
      if (bad) return bad;
      const ev = c.q.get("event");
      const who = c.q.get("distinct_id");
      const limit = Math.min(Number(c.q.get("limit") ?? 100) || 100, 1000);
      const rows = Object.values(c.sim.table("captured"))
        .filter((e) => (!ev || e.event === ev) && (!who || e.distinct_id === who))
        .reverse()
        .slice(0, limit);
      return ok({ next: null, results: rows });
    },
  ],
];

// ---------- scenarios ----------

function makeProject(sim: Sim, name: string) {
  sim.put("projects", { id: 1, name, api_token: POSTHOG_PROJECT_TOKEN, created_at: new Date(sim.clock).toISOString() });
}

function flag(sim: Sim, key: string, name: string, filters: Json) {
  sim.put("feature_flags", { id: sim.next("flag_id"), key, name, active: true, deleted: false, version: 1, filters, created_at: new Date(sim.clock).toISOString() });
}

export const posthog: Vendor = {
  name: "posthog",
  title: "PostHog",
  defaultPort: 4019,
  connect: (url) => `new PostHog("${POSTHOG_PROJECT_TOKEN}", { host: "${url}" })`,
  parseBody(raw) {
    return raw ? JSON.parse(raw) : {};
  },
  async handle(req, sim) {
    // PostHog paths end in "/"; the matcher ignores trailing slashes. The query string (?v=2) isn't needed.
    return (await dispatch(routes, req.method, req.path, { req, sim, b: req.body ?? {}, q: req.query })) ?? fail(404, "invalid_request", "not_found", "Endpoint not found.");
  },
  pageParam: { name: "limit", default: 100 },
  rateLimit: { requests: 240, perMs: 60_000, status: 429, note: "PostHog's private API limit, 240 requests per minute" },
  rejected(status) {
    if (status === 401) return badKey();
    if (status === 429) return fail(429, "throttled_error", "throttled", "Request was throttled. Expected available in 60 seconds.");
    return fail(status, "server_error", "error", "A server error occurred.");
  },
  scenarios: {
    empty: {
      description: "A project with no events, people or flags.",
      load(sim) {
        makeProject(sim, "Default project");
      },
    },
    growth: {
      description: "Harbor Labs: 3 people (one on the pro plan), a 50% rollout flag, a 50/50 pricing experiment with payloads, a beta flag for staff emails, and some captured events.",
      load(sim) {
        makeProject(sim, "Harbor Labs");
        flag(sim, "new-checkout", "New checkout flow", { groups: [{ properties: [], rollout_percentage: 50 }] });
        flag(sim, "pricing-experiment", "Annual pricing test", {
          groups: [{ properties: [], rollout_percentage: 100 }],
          multivariate: {
            variants: [
              { key: "control", rollout_percentage: 50 },
              { key: "annual-discount", rollout_percentage: 50 },
            ],
          },
          payloads: { control: { price: 18 }, "annual-discount": { price: 15, badge: "Save 17%" } },
        });
        flag(sim, "beta-export", "Streaming export beta", { groups: [{ properties: [{ key: "email", value: "@harbor.example", operator: "icontains", type: "person" }], rollout_percentage: 100 }] });
        const ev = (event: string, distinct_id: string, properties: Json = {}) => {
          sim.clock += 600_000;
          ingest(sim, { event, distinct_id, properties });
        };
        ev("$identify", "user_ada", { $set: { email: "ada@harbor.example", plan: "pro" } });
        ev("$identify", "user_ben", { $set: { email: "ben@northwind.example", plan: "free" } });
        ev("$identify", "user_cleo", { $set: { email: "cleo@lumen.example", plan: "free" } });
        ev("$pageview", "user_ada", { $current_url: "https://app.harbor.example/export" });
        ev("export_started", "user_ada", { rows: 120_000 });
        ev("export_failed", "user_ada", { reason: "timeout" });
        ev("$pageview", "user_ben", { $current_url: "https://app.harbor.example/pricing" });
      },
    },
  },
};
