// A local, stateful stand-in for Okta's Management API (v1): users with Okta's lifecycle states,
// SCIM-style search and filter, the default password policy, groups and memberships, and the
// System Log, written from Okta's public reference. Point the SDK at it with
// new Client({ orgUrl: "<base>", token: "anything" }).
import { createHash } from "node:crypto";
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

type C = { req: Req; sim: Sim; b: Json; q: URLSearchParams; base: string };
type Obj = Record<string, Json>;
type Pred = (u: Obj) => boolean;

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
const oktaId = (sim: Sim, prefix: string) => `${prefix}${createHash("sha1").update(`${sim.seed}:${prefix}:${sim.next(`okta:${prefix}`)}`).digest("base64url").replace(/[-_]/g, "x").slice(0, 17)}`;
const hashPw = (pw: string) => createHash("sha256").update(pw).digest("hex");

function error(sim: Sim, status: number, code: string, summary: string, causes: string[] = []): Res {
  return { status, body: { errorCode: code, errorSummary: summary, errorLink: code, errorId: `oae${createHash("md5").update(`${sim.seed}:${sim.next("err")}`).digest("base64url").slice(0, 19)}`, errorCauses: causes.map((errorSummary) => ({ errorSummary })) } };
}
const notFound = (sim: Sim, what: string, id: string) => error(sim, 404, "E0000007", `Not found: Resource not found: ${id} (${what})`);
const validation = (sim: Sim, field: string, cause: string) => error(sim, 400, "E0000001", `Api validation failed: ${field}`, [`${field}: ${cause}`]);

// ---------- users ----------

const PROFILE_REQUIRED = ["firstName", "lastName", "email", "login"];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Okta's default password policy. */
function passwordProblem(pw: string, profile: Obj): string | undefined {
  // shortcut: "parts of your username" is read as the pieces of the login before the @.
  const parts = String(profile.login ?? "").split("@")[0].split(/[._-]/).filter((p) => p.length >= 3);
  const ok = pw.length >= 8 && /[a-z]/.test(pw) && /[A-Z]/.test(pw) && /\d/.test(pw) && !parts.some((p) => pw.toLowerCase().includes(p.toLowerCase()));
  return ok ? undefined : "Password requirements were not met. Password requirements: at least 8 characters, a lowercase letter, an uppercase letter, a number, no parts of your username.";
}

function profileProblem(c: C, profile: Obj, self?: string): Res | undefined {
  for (const k of PROFILE_REQUIRED) if (!profile[k]) return validation(c.sim, k, "The field cannot be left blank");
  if (!EMAIL.test(profile.email)) return validation(c.sim, "email", "Does not match required pattern");
  const clash = Object.values(c.sim.table("users")).some((u) => u.id !== self && String(u.profile.login).toLowerCase() === String(profile.login).toLowerCase());
  return clash ? validation(c.sim, "login", "An object with this field already exists in the current organization") : undefined;
}

function userOut(c: { base: string }, u: Obj) {
  const self = `${c.base}/api/v1/users/${u.id}`;
  return {
    id: u.id,
    status: u.status,
    created: iso(u.created),
    activated: iso(u.activated),
    statusChanged: iso(u.statusChanged),
    lastLogin: null,
    lastUpdated: iso(u.lastUpdated),
    passwordChanged: iso(u.passwordChanged),
    type: { id: "oty1understudyusr0x7" },
    profile: u.profile,
    credentials: { ...(u.password ? { password: {} } : {}), provider: { type: "OKTA", name: "OKTA" } },
    _links: { self: { href: self }, ...(u.status === "ACTIVE" ? { suspend: { href: `${self}/lifecycle/suspend`, method: "POST" }, deactivate: { href: `${self}/lifecycle/deactivate`, method: "POST" } } : {}) },
  };
}

function groupOut(c: { base: string }, g: Obj) {
  return { id: g.id, created: iso(g.created), lastUpdated: iso(g.lastUpdated), lastMembershipUpdated: iso(g.lastMembershipUpdated), objectClass: ["okta:user_group"], type: "OKTA_GROUP", profile: g.profile, _links: { users: { href: `${c.base}/api/v1/groups/${g.id}/users` }, apps: { href: `${c.base}/api/v1/groups/${g.id}/apps` } } };
}

const findUser = (c: C, ref: string) => c.sim.get("users", ref) ?? Object.values(c.sim.table("users")).find((u) => String(u.profile.login).toLowerCase() === ref.toLowerCase());

/** Writes a System Log entry and emits it as an event hook delivery. */
function log(c: C, eventType: string, displayMessage: string, target: Obj, targetType: "User" | "UserGroup") {
  const entry = c.sim.put("logs", {
    id: oktaId(c.sim, "log"),
    uuid: createHash("sha1").update(`${c.sim.seed}:log:${c.sim.next("uuid")}`).digest("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5"),
    published: iso(c.sim.clock),
    eventType,
    displayMessage,
    severity: "INFO",
    outcome: { result: "SUCCESS", reason: null },
    actor: { id: "00uapiactor0understudy", type: "PublicClientApp", alternateId: "understudy-api-token", displayName: "Understudy API token" },
    target: [{ id: target.id, type: targetType, alternateId: targetType === "User" ? target.profile.login : target.profile.name, displayName: targetType === "User" ? `${target.profile.firstName} ${target.profile.lastName}` : target.profile.name }],
  });
  c.sim.emit(eventType, { eventType, data: { events: [entry] } }, c.sim.forwards.map((url) => ({ url, headers: () => ({}) })));
}

function setStatus(c: C, u: Obj, status: string) {
  u.status = status;
  u.statusChanged = c.sim.clock;
  u.lastUpdated = c.sim.clock;
  if (status === "ACTIVE" && !u.activated) u.activated = c.sim.clock;
}

// ---------- SCIM-style expressions (search and filter) ----------

function field(row: Obj, path: string): Json {
  if (["created", "lastUpdated", "activated", "statusChanged"].includes(path)) return iso(row[path]);
  if (path.startsWith("profile.")) return row.profile[path.slice(8)];
  if (path === "type.id") return "oty1understudyusr0x7";
  return row[path];
}

class SearchError extends Error {}

/** Parses `profile.department eq "Engineering" and (status eq "ACTIVE" or status eq "STAGED")`. */
function compile(expr: string): Pred {
  const toks = expr.match(/"(?:[^"\\]|\\.)*"|\(|\)|[^\s()]+/g) ?? [];
  let p = 0;
  const bad = (why: string): never => {
    throw new SearchError(`Invalid search criteria. ${why}`);
  };
  const lower = (v: Json) => (typeof v === "string" ? v.toLowerCase() : v);
  const clause = (): Pred => {
    if (toks[p] === "(") {
      p++;
      const inner = or();
      if (toks[p++] !== ")") bad("Missing closing parenthesis.");
      return inner;
    }
    if (toks[p]?.toLowerCase() === "not") {
      p++;
      const inner = clause();
      return (u) => !inner(u);
    }
    const path = toks[p++];
    const op = toks[p++]?.toLowerCase();
    if (!path || !op) bad("Incomplete expression.");
    if (op === "pr") return (u) => ![undefined, null, ""].includes(field(u, path));
    const raw = toks[p++] ?? bad(`Missing value after ${op}.`);
    const value: Json = raw.startsWith('"') ? JSON.parse(raw) : raw === "true" ? true : raw === "false" ? false : raw === "null" ? null : Number.isNaN(Number(raw)) ? bad(`Invalid value ${raw}.`) : Number(raw);
    const v = lower(value);
    const tests: Record<string, (a: Json) => boolean> = {
      eq: (a) => (Array.isArray(a) ? a.map(lower).includes(v) : lower(a) === v),
      ne: (a) => lower(a) !== v,
      sw: (a) => typeof a === "string" && a.toLowerCase().startsWith(String(v)),
      co: (a) => typeof a === "string" && a.toLowerCase().includes(String(v)),
      gt: (a) => a != null && lower(a) > v,
      ge: (a) => a != null && lower(a) >= v,
      lt: (a) => a != null && lower(a) < v,
      le: (a) => a != null && lower(a) <= v,
    };
    const test = tests[op] ?? bad(`Unsupported operator ${op}.`);
    return (u) => test(field(u, path));
  };
  const chain = (next: () => Pred, kw: string, join: (a: boolean, b: boolean) => boolean) => (): Pred => {
    let l = next();
    while (toks[p]?.toLowerCase() === kw) {
      p++;
      const a = l;
      const r = next();
      l = (u) => join(a(u), r(u));
    }
    return l;
  };
  const and = chain(clause, "and", (a, b) => a && b);
  const or = chain(and, "or", (a, b) => a || b);
  const pred = or();
  if (p < toks.length) bad(`Unexpected token ${toks[p]}.`);
  return pred;
}

/** Applies ?search= or ?filter= when present; returns a 400 for a bad expression. */
function applyExpr(c: C, rows: Obj[]): Obj[] | Res {
  const expr = c.q.get("search") ?? c.q.get("filter");
  if (!expr) return rows;
  try {
    return rows.filter(compile(expr));
  } catch (e) {
    if (e instanceof SearchError) return error(c.sim, 400, "E0000031", e.message);
    throw e;
  }
}

/** Okta pages with an opaque `after` cursor and a Link header, rel="next". */
function paged(c: C, rows: Obj[], out: (r: Obj) => Obj, path: string, max = 200): Res {
  const limit = Math.min(Number(c.q.get("limit") ?? max) || max, max);
  const after = c.q.get("after");
  const start = after ? rows.findIndex((r) => r.id === after) + 1 : 0;
  const page = rows.slice(start, start + limit);
  const links = [`<${c.base}${path}?${c.q.toString()}>; rel="self"`];
  if (start + limit < rows.length) {
    const next = new URLSearchParams(c.q);
    next.set("after", page.at(-1)!.id);
    next.set("limit", String(limit));
    links.push(`<${c.base}${path}?${next.toString()}>; rel="next"`);
  }
  return { status: 200, body: page.map(out), headers: { link: links.join(", ") } };
}

// ---------- routes ----------

function withUser(fn: (c: C, u: Obj) => Res) {
  return (c: C, p: Record<string, string>) => {
    const u = findUser(c, decodeURIComponent(p.id));
    return u ? fn(c, u) : notFound(c.sim, "User", p.id);
  };
}

function withGroup(fn: (c: C, g: Obj, p: Record<string, string>) => Res) {
  return (c: C, p: Record<string, string>) => {
    const g = c.sim.get("groups", p.gid);
    return g ? fn(c, g, p) : notFound(c.sim, "UserGroup", p.gid);
  };
}

function lifecycle(name: string, from: string[], to: (u: Obj) => string, eventType: string, word: string) {
  return withUser((c, u) => {
    if (name === "activate" && u.status === "ACTIVE") return error(c.sim, 403, "E0000016", "Activation failed because the user is already active");
    if (!from.includes(u.status)) return error(c.sim, 400, "E0000001", `Api validation failed: ${name}`, [`Cannot ${name} a user that is ${u.status}.`]);
    setStatus(c, u, to(u));
    log(c, eventType, `${word} Okta user`, u, "User");
    // activate with sendEmail=false returns the activation link instead of emailing it.
    if (name === "activate" && c.q.get("sendEmail") === "false" && u.status !== "ACTIVE") {
      const token = createHash("sha1").update(`${c.sim.seed}:act:${u.id}`).digest("base64url").slice(0, 20);
      return { status: 200, body: { activationUrl: `${c.base}/welcome/${token}`, activationToken: token } };
    }
    return { status: 200, body: {} };
  });
}

function updateUser(c: C, u: Obj, replace: boolean): Res {
  const b = c.b ?? {};
  const profile = replace ? { ...(b.profile ?? {}) } : { ...u.profile, ...(b.profile ?? {}) };
  const bad = profileProblem(c, profile, u.id);
  if (bad) return bad;
  const pw = b.credentials?.password?.value;
  if (pw) {
    const why = passwordProblem(pw, profile);
    if (why) return validation(c.sim, "password", why);
    u.password = hashPw(pw);
    u.passwordChanged = c.sim.clock;
  }
  u.profile = profile;
  u.lastUpdated = c.sim.clock;
  log(c, "user.account.update_profile", "Update user profile for Okta", u, "User");
  return { status: 200, body: userOut(c, u) };
}

const users = (c: C) => Object.values(c.sim.table("users"));
const memberships = (c: C) => Object.values(c.sim.table("members"));

const routes: Route<C>[] = [
  [
    "GET",
    "/api/v1/users",
    (c) => {
      // A plain list leaves out DEPROVISIONED users unless a search or filter asks for them, as in Okta.
      const base = c.q.get("search") || c.q.get("filter") ? users(c) : users(c).filter((u) => u.status !== "DEPROVISIONED");
      const filtered = applyExpr(c, base);
      if (!Array.isArray(filtered)) return filtered;
      const q = c.q.get("q")?.toLowerCase();
      const rows = q ? filtered.filter((u) => ["firstName", "lastName", "email", "login"].some((k) => String(u.profile[k] ?? "").toLowerCase().startsWith(q))) : filtered;
      const sortBy = c.q.get("sortBy");
      if (sortBy) rows.sort((a, b) => String(field(a, sortBy) ?? "").localeCompare(String(field(b, sortBy) ?? "")) * (c.q.get("sortOrder") === "desc" ? -1 : 1));
      return paged(c, rows, (u) => userOut(c, u), "/api/v1/users");
    },
  ],
  [
    "POST",
    "/api/v1/users",
    (c) => {
      const b = c.b ?? {};
      const profile = b.profile ?? {};
      const bad = profileProblem(c, profile);
      if (bad) return bad;
      const pw = b.credentials?.password?.value;
      const why = pw ? passwordProblem(pw, profile) : undefined;
      if (why) return validation(c.sim, "password", why);
      const groupIds: string[] = b.groupIds ?? [];
      const missing = groupIds.find((g) => !c.sim.get("groups", g));
      if (missing) return notFound(c.sim, "UserGroup", missing);
      const u = c.sim.put("users", { id: oktaId(c.sim, "00u"), profile, password: pw ? hashPw(pw) : undefined, status: "STAGED", created: c.sim.clock, lastUpdated: c.sim.clock, statusChanged: null, activated: null, passwordChanged: pw ? c.sim.clock : null });
      log(c, "user.lifecycle.create", "Create Okta user", u, "User");
      if (c.q.get("activate") !== "false") {
        setStatus(c, u, pw ? "ACTIVE" : "PROVISIONED");
        log(c, "user.lifecycle.activate", "Activate Okta user", u, "User");
      }
      for (const g of groupIds) c.sim.put("members", { id: `${g}:${u.id}`, group: g, user: u.id });
      return { status: 200, body: userOut(c, u) };
    },
  ],
  ["GET", "/api/v1/users/:id", withUser((c, u) => ({ status: 200, body: userOut(c, u) }))],
  ["POST", "/api/v1/users/:id", withUser((c, u) => updateUser(c, u, false))],
  ["PUT", "/api/v1/users/:id", withUser((c, u) => updateUser(c, u, true))],
  [
    "DELETE",
    "/api/v1/users/:id",
    withUser((c, u) => {
      // The first delete deactivates; deleting a DEPROVISIONED user removes it, as in Okta.
      if (u.status !== "DEPROVISIONED") {
        setStatus(c, u, "DEPROVISIONED");
        log(c, "user.lifecycle.deactivate", "Deactivate Okta user", u, "User");
        return { status: 204, body: "" };
      }
      delete c.sim.table("users")[u.id];
      for (const m of memberships(c)) if (m.user === u.id) delete c.sim.table("members")[m.id];
      log(c, "user.lifecycle.delete.completed", "Delete Okta user", u, "User");
      return { status: 204, body: "" };
    }),
  ],
  ["POST", "/api/v1/users/:id/lifecycle/activate", lifecycle("activate", ["STAGED", "DEPROVISIONED"], (u) => (u.password ? "ACTIVE" : "PROVISIONED"), "user.lifecycle.activate", "Activate")],
  ["POST", "/api/v1/users/:id/lifecycle/reactivate", lifecycle("reactivate", ["PROVISIONED"], () => "PROVISIONED", "user.lifecycle.reactivate", "Reactivate")],
  ["POST", "/api/v1/users/:id/lifecycle/deactivate", lifecycle("deactivate", ["STAGED", "PROVISIONED", "ACTIVE", "RECOVERY", "PASSWORD_EXPIRED", "LOCKED_OUT", "SUSPENDED"], () => "DEPROVISIONED", "user.lifecycle.deactivate", "Deactivate")],
  ["POST", "/api/v1/users/:id/lifecycle/suspend", lifecycle("suspend", ["ACTIVE"], () => "SUSPENDED", "user.lifecycle.suspend", "Suspend")],
  ["POST", "/api/v1/users/:id/lifecycle/unsuspend", lifecycle("unsuspend", ["SUSPENDED"], () => "ACTIVE", "user.lifecycle.unsuspend", "Unsuspend")],
  ["POST", "/api/v1/users/:id/lifecycle/unlock", lifecycle("unlock", ["LOCKED_OUT"], () => "ACTIVE", "user.account.unlock", "Unlock")],
  [
    "GET",
    "/api/v1/users/:id/groups",
    withUser((c, u) => {
      const gs = memberships(c).filter((m) => m.user === u.id).map((m) => c.sim.get("groups", m.group));
      return paged(c, gs, (g) => groupOut(c, g), `/api/v1/users/${u.id}/groups`);
    }),
  ],

  // Groups
  [
    "GET",
    "/api/v1/groups",
    (c) => {
      const q = c.q.get("q")?.toLowerCase();
      const rows = applyExpr(c, Object.values(c.sim.table("groups")).filter((g) => !q || String(g.profile.name).toLowerCase().startsWith(q)));
      return Array.isArray(rows) ? paged(c, rows, (g) => groupOut(c, g), "/api/v1/groups", 10000) : rows;
    },
  ],
  [
    "POST",
    "/api/v1/groups",
    (c) => {
      const name = c.b?.profile?.name;
      if (!name) return validation(c.sim, "name", "The field cannot be left blank");
      if (Object.values(c.sim.table("groups")).some((g) => g.profile.name === name)) return validation(c.sim, "name", "An object with this field already exists in the current organization");
      const g = c.sim.put("groups", { id: oktaId(c.sim, "00g"), profile: { name, description: c.b.profile.description ?? null }, created: c.sim.clock, lastUpdated: c.sim.clock, lastMembershipUpdated: c.sim.clock });
      log(c, "group.lifecycle.create", "Create okta group", g, "UserGroup");
      return { status: 200, body: groupOut(c, g) };
    },
  ],
  ["GET", "/api/v1/groups/:gid", withGroup((c, g) => ({ status: 200, body: groupOut(c, g) }))],
  [
    "PUT",
    "/api/v1/groups/:gid",
    withGroup((c, g) => {
      if (!c.b?.profile?.name) return validation(c.sim, "name", "The field cannot be left blank");
      g.profile = { name: c.b.profile.name, description: c.b.profile.description ?? null };
      g.lastUpdated = c.sim.clock;
      return { status: 200, body: groupOut(c, g) };
    }),
  ],
  [
    "DELETE",
    "/api/v1/groups/:gid",
    withGroup((c, g) => {
      delete c.sim.table("groups")[g.id];
      for (const m of memberships(c)) if (m.group === g.id) delete c.sim.table("members")[m.id];
      log(c, "group.lifecycle.delete", "Delete okta group", g, "UserGroup");
      return { status: 204, body: "" };
    }),
  ],
  [
    "GET",
    "/api/v1/groups/:gid/users",
    withGroup((c, g) => paged(c, memberships(c).filter((m) => m.group === g.id).map((m) => c.sim.get("users", m.user)), (u) => userOut(c, u), `/api/v1/groups/${g.id}/users`, 1000)),
  ],
  [
    "PUT",
    "/api/v1/groups/:gid/users/:uid",
    withGroup((c, g, p) => {
      const u = findUser(c, p.uid);
      if (!u) return notFound(c.sim, "User", p.uid);
      if (!c.sim.get("members", `${g.id}:${u.id}`)) {
        c.sim.put("members", { id: `${g.id}:${u.id}`, group: g.id, user: u.id });
        g.lastMembershipUpdated = c.sim.clock;
        log(c, "group.user_membership.add", "Add user to group membership", u, "User");
      }
      return { status: 204, body: "" };
    }),
  ],
  [
    "DELETE",
    "/api/v1/groups/:gid/users/:uid",
    withGroup((c, g, p) => {
      const u = findUser(c, p.uid);
      if (!u) return notFound(c.sim, "User", p.uid);
      if (c.sim.get("members", `${g.id}:${u.id}`)) {
        delete c.sim.table("members")[`${g.id}:${u.id}`];
        g.lastMembershipUpdated = c.sim.clock;
        log(c, "group.user_membership.remove", "Remove user from group membership", u, "User");
      }
      return { status: 204, body: "" };
    }),
  ],

  // System Log
  [
    "GET",
    "/api/v1/logs",
    (c) => {
      const since = c.q.get("since") ? Date.parse(String(c.q.get("since"))) : 0;
      const pred = c.q.get("filter") ? logFilter(String(c.q.get("filter"))) : () => true;
      const rows = Object.values(c.sim.table("logs")).filter((l) => Date.parse(l.published) >= since && pred(l));
      if (c.q.get("sortOrder") === "DESCENDING") rows.reverse();
      return paged(c, rows, (l) => l, "/api/v1/logs", 1000);
    },
  ],
];

/** System Log filters: `eventType eq "..."`, `target.id eq "..."`, joined by and/or. */
function logFilter(expr: string): (l: Obj) => boolean {
  // shortcut: and/or are not mixed; one connective applies to the whole filter.
  const tests = [...expr.matchAll(/(eventType|target\.id|outcome\.result|severity)\s+eq\s+"([^"]*)"/g)].map(([, k, v]) => (l: Obj) => (k === "target.id" ? l.target.some((t: Obj) => t.id === v) : k === "outcome.result" ? l.outcome.result === v : l[k] === v));
  return /\bor\b/i.test(expr) ? (l) => tests.some((t) => t(l)) : (l) => tests.every((t) => t(l));
}

// ---------- scenarios ----------

function seedUser(sim: Sim, first: string, last: string, department: string, status: string, title: string | null = null) {
  sim.clock += 3_600_000;
  const login = `${first.toLowerCase()}@harbor.example`;
  const hasPw = status === "ACTIVE" || status === "SUSPENDED";
  return sim.put("users", { id: oktaId(sim, "00u"), profile: { firstName: first, lastName: last, email: login, login, department, title, mobilePhone: null }, password: hasPw ? hashPw(`Seeded-${first}-1`) : undefined, status, created: sim.clock, lastUpdated: sim.clock, statusChanged: sim.clock, activated: status === "STAGED" ? null : sim.clock, passwordChanged: hasPw ? sim.clock : null });
}

export const okta: Vendor = {
  name: "okta",
  title: "Okta",
  defaultPort: 4028,
  connect: (url) => `new Client({ orgUrl: "${url}", token: "anything" })`,
  parseBody(raw) {
    return raw ? JSON.parse(raw) : {};
  },
  async handle(req, sim) {
    if (!/^SSWS \S+/.test(String(req.headers.authorization ?? ""))) return error(sim, 401, "E0000011", "Invalid token provided");
    const c: C = { req, sim, b: req.body, q: req.query, base: `http://${String(req.headers.host ?? `127.0.0.1:${sim.port}`)}` };
    return (await dispatch(routes, req.method, req.path, c)) ?? error(sim, 404, "E0000022", "The endpoint does not support the provided HTTP method");
  },
  pageParam: { name: "limit", default: 200 },
  rateLimit: { requests: 600, perMs: 60_000, status: 429, note: "Okta's default of 600 requests a minute for /api/v1/users" },
  rejected(status, sim) {
    if (status === 401) return error(sim, 401, "E0000011", "Invalid token provided");
    if (status === 429) return { ...error(sim, 429, "E0000047", "API call exceeded rate limit due to too many requests."), headers: { "x-rate-limit-limit": "600", "x-rate-limit-remaining": "0", "x-rate-limit-reset": String(Math.floor(sim.clock / 1000) + 60) } };
    return error(sim, status, "E0000009", "Internal Server Error");
  },
  scenarios: {
    empty: { description: "An Okta org with no users or groups.", load() {} },
    workforce: {
      description: "Harbor Labs' Okta org: 5 people (2 active, 1 suspended, 1 staged, 1 departed and DEPROVISIONED) and Engineering and Sales groups.",
      load(sim) {
        const ada = seedUser(sim, "Ada", "Park", "Engineering", "ACTIVE", "Staff Engineer");
        const ben = seedUser(sim, "Ben", "Ortiz", "Sales", "ACTIVE");
        const cleo = seedUser(sim, "Cleo", "Hart", "Engineering", "SUSPENDED");
        seedUser(sim, "Dev", "Shah", "Engineering", "STAGED");
        seedUser(sim, "Eli", "Nguyen", "Sales", "DEPROVISIONED");
        const group = (name: string, description: string | null) => sim.put("groups", { id: oktaId(sim, "00g"), profile: { name, description }, created: sim.clock, lastUpdated: sim.clock, lastMembershipUpdated: sim.clock });
        const eng = group("Engineering", "Everyone who ships code");
        const sales = group("Sales", null);
        for (const [g, u] of [[eng, ada], [eng, cleo], [sales, ben]]) sim.put("members", { id: `${g.id}:${u.id}`, group: g.id, user: u.id });
      },
    },
  },
};
