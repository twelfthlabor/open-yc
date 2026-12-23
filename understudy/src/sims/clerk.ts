// A local, stateful stand-in for Clerk's Backend API (v1): users, organizations, memberships and
// invitations, written from Clerk's public reference. Point the official SDK at it with
// createClerkClient({ secretKey: "sk_test_x", apiUrl: "<base>" }).
import { createHash, createHmac } from "node:crypto";
import { decodeForm } from "../core/form.ts";
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

/** Signing secret for `--forward clerk=URL` deliveries (Svix headers, like Clerk's webhooks). */
export const CLERK_WEBHOOK_SECRET = `whsec_${Buffer.from("understudy-clerk-webhook-secret!").toString("base64")}`;

type C = { req: Req; sim: Sim; b: Json; q: Json };
type Obj = Record<string, Json>;

function fail(sim: Sim, status: number, code: string, message: string, param?: string): Res {
  return { status, body: { errors: [{ code, message, long_message: message, ...(param ? { meta: { param_name: param } } : {}) }], clerk_trace_id: createHash("md5").update(`${sim.seed}:${sim.next("trace")}`).digest("hex") } };
}
// @clerk/backend parses a body only when content-type is exactly "application/json", as Clerk sends.
const json = (r: Res): Res => ({ ...r, headers: { ...r.headers, "content-type": "application/json" } });
const notFound = (sim: Sim) => fail(sim, 404, "resource_not_found", "not found");
const id = (sim: Sim, prefix: string) => `${prefix}_${createHash("sha1").update(`${sim.seed}:clerk:${prefix}:${sim.next(prefix)}`).digest("base64url").replace(/[-_]/g, "").slice(0, 27)}`;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLES = ["org:admin", "org:member"];

// ---------- views ----------

const emailOut = (e: Obj) => ({ object: "email_address", id: e.id, email_address: e.email, verification: { status: "verified", strategy: "admin", attempts: null, expire_at: null }, linked_to: [] });

function userOut(u: Obj) {
  return {
    object: "user",
    id: u.id,
    external_id: u.external_id ?? null,
    username: u.username ?? null,
    first_name: u.first_name ?? null,
    last_name: u.last_name ?? null,
    image_url: "",
    has_image: false,
    primary_email_address_id: u.emails[0]?.id ?? null,
    primary_phone_number_id: null,
    primary_web3_wallet_id: null,
    password_enabled: !!u.password,
    two_factor_enabled: false,
    totp_enabled: false,
    backup_code_enabled: false,
    email_addresses: u.emails.map(emailOut),
    phone_numbers: [],
    web3_wallets: [],
    external_accounts: [],
    enterprise_accounts: [],
    public_metadata: u.public_metadata,
    private_metadata: u.private_metadata,
    unsafe_metadata: u.unsafe_metadata,
    banned: u.banned,
    locked: false,
    last_sign_in_at: null,
    last_active_at: null,
    created_at: u.created_at,
    updated_at: u.updated_at,
    create_organization_enabled: true,
    delete_self_enabled: true,
  };
}

function orgOut(sim: Sim, o: Obj) {
  return {
    object: "organization",
    id: o.id,
    name: o.name,
    slug: o.slug,
    image_url: "",
    has_image: false,
    created_by: o.created_by,
    created_at: o.created_at,
    updated_at: o.updated_at,
    public_metadata: o.public_metadata,
    private_metadata: o.private_metadata,
    max_allowed_memberships: o.max_allowed_memberships,
    admin_delete_enabled: true,
    members_count: Object.values(sim.table("memberships")).filter((m) => m.org === o.id).length,
  };
}

function membershipOut(sim: Sim, m: Obj) {
  const u = sim.get("users", m.user);
  return {
    object: "organization_membership",
    id: m.id,
    role: m.role,
    role_name: m.role === "org:admin" ? "Admin" : "Member",
    permissions: m.role === "org:admin" ? ["org:sys_memberships:manage", "org:sys_profile:manage"] : ["org:sys_memberships:read"],
    public_metadata: m.public_metadata,
    private_metadata: {},
    created_at: m.created_at,
    updated_at: m.updated_at,
    organization: orgOut(sim, sim.get("organizations", m.org)),
    public_user_data: { user_id: u.id, identifier: u.emails[0]?.email ?? u.username, first_name: u.first_name ?? null, last_name: u.last_name ?? null, image_url: "", has_image: false },
  };
}

const invitationOut = (i: Obj) => ({ object: "invitation", id: i.id, email_address: i.email, public_metadata: i.public_metadata, status: i.status, revoked: i.status === "revoked", url: `https://accounts.understudy.local/sign-up?__clerk_ticket=${i.id}`, expires_at: i.expires_at, created_at: i.created_at, updated_at: i.updated_at });

// ---------- events ----------

function event(sim: Sim, type: string, data: Obj) {
  sim.emit(
    type,
    { object: "event", type, data, timestamp: sim.clock, instance_id: "ins_understudy" },
    sim.forwards.map((url) => ({
      url,
      headers: (raw: string) => {
        const msgId = `msg_${createHash("sha1").update(`${sim.seed}:${sim.next("msg")}`).digest("hex").slice(0, 24)}`;
        const ts = String(Math.floor(Date.now() / 1000));
        const sig = createHmac("sha256", Buffer.from(CLERK_WEBHOOK_SECRET.slice(6), "base64")).update(`${msgId}.${ts}.${raw}`).digest("base64");
        return { "svix-id": msgId, "svix-timestamp": ts, "svix-signature": `v1,${sig}` };
      },
    })),
  );
}

// ---------- helpers ----------

const list = (v: Json): string[] => (v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);
const emailTaken = (sim: Sim, email: string) => Object.values(sim.table("users")).some((u) => u.emails.some((e: Obj) => e.email === email.toLowerCase()));

function mergeMeta(target: Obj, patch: Json) {
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === null) delete target[k];
    else target[k] = v;
  }
}

function filterUsers(c: C): Obj[] {
  const emails = list(c.q.email_address).map((e) => e.toLowerCase());
  const ids = list(c.q.user_id);
  const query = String(c.q.query ?? "").toLowerCase();
  const rows = Object.values(c.sim.table("users")).filter(
    (u) =>
      (!emails.length || u.emails.some((e: Obj) => emails.includes(e.email))) &&
      (!ids.length || ids.includes(u.id)) &&
      (!query || `${u.first_name ?? ""} ${u.last_name ?? ""} ${u.username ?? ""} ${u.emails.map((e: Obj) => e.email).join(" ")}`.toLowerCase().includes(query)),
  );
  const order = String(c.q.order_by ?? "-created_at");
  const key = order.replace(/^[+-]/, "");
  const dir = order.startsWith("+") ? 1 : -1;
  // Ties (same created_at) fall back to insertion order, in the same direction.
  return rows.sort((a, b) => (a[key] === b[key] ? a.seq - b.seq : a[key] < b[key] ? -1 : 1) * dir);
}

function page<T>(c: C, rows: T[]) {
  const limit = Math.min(Number(c.q.limit ?? 10) || 10, 500);
  const offset = Number(c.q.offset ?? 0) || 0;
  return rows.slice(offset, offset + limit);
}

function createUser(c: C, b: Obj): Res {
  const emails = list(b.email_address).map((e) => e.toLowerCase());
  for (const e of emails) {
    if (!EMAIL.test(e)) return fail(c.sim, 422, "form_param_format_invalid", "email_address must be a valid email address.", "email_address");
    if (emailTaken(c.sim, e)) return fail(c.sim, 422, "form_identifier_exists", "That email address is taken. Please try another.", "email_address");
  }
  if (!emails.length && !b.username && !b.phone_number) return fail(c.sim, 422, "form_data_missing", "at least one identifier (email_address, phone_number or username) is required.", "email_address");
  if (b.username && Object.values(c.sim.table("users")).some((u) => u.username === b.username)) return fail(c.sim, 422, "form_identifier_exists", "That username is taken. Please try another.", "username");
  if (b.password !== undefined && String(b.password).length < 8) return fail(c.sim, 422, "form_password_length_too_short", "Passwords must be 8 characters or more.", "password");
  const u = c.sim.put("users", {
    id: id(c.sim, "user"),
    seq: c.sim.next("seq"),
    emails: emails.map((email) => ({ id: id(c.sim, "idn"), email })),
    username: b.username,
    first_name: b.first_name,
    last_name: b.last_name,
    external_id: b.external_id,
    // Only a hash is kept, so state dumps never show the password.
    password: b.password ? createHash("sha256").update(String(b.password)).digest("hex") : undefined,
    public_metadata: b.public_metadata ?? {},
    private_metadata: b.private_metadata ?? {},
    unsafe_metadata: b.unsafe_metadata ?? {},
    banned: false,
    created_at: c.sim.clock,
    updated_at: c.sim.clock,
  });
  event(c.sim, "user.created", userOut(u));
  return { status: 200, body: userOut(u) };
}

function withUser(fn: (c: C, u: Obj) => Res) {
  return (c: C, p: Record<string, string>) => {
    const u = c.sim.get("users", p.id);
    return u ? fn(c, u) : notFound(c.sim);
  };
}

function withOrg(fn: (c: C, o: Obj, p: Record<string, string>) => Res) {
  return (c: C, p: Record<string, string>) => {
    const o = c.sim.get("organizations", p.org) ?? Object.values(c.sim.table("organizations")).find((x) => x.slug === p.org);
    return o ? fn(c, o, p) : notFound(c.sim);
  };
}

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const membership = (c: C, o: Obj, user: string) => Object.values(c.sim.table("memberships")).find((x) => x.org === o.id && x.user === user);

function setBanned(banned: boolean) {
  return withUser((c, u) => {
    u.banned = banned;
    u.updated_at = c.sim.clock;
    event(c.sim, "user.updated", userOut(u));
    return { status: 200, body: userOut(u) };
  });
}

const routes: Route<C>[] = [
  // Users
  ["GET", "/v1/users", (c) => ({ status: 200, body: page(c, filterUsers(c)).map(userOut) })],
  ["GET", "/v1/users/count", (c) => ({ status: 200, body: { object: "total_count", total_count: filterUsers(c).length } })],
  ["POST", "/v1/users", (c) => createUser(c, c.b ?? {})],
  ["GET", "/v1/users/:id", withUser((_c, u) => ({ status: 200, body: userOut(u) }))],
  [
    "PATCH",
    "/v1/users/:id",
    withUser((c, u) => {
      const b = c.b ?? {};
      if (b.username && Object.values(c.sim.table("users")).some((x) => x.id !== u.id && x.username === b.username)) return fail(c.sim, 422, "form_identifier_exists", "That username is taken. Please try another.", "username");
      if (b.primary_email_address_id) {
        const at = u.emails.findIndex((e: Obj) => e.id === b.primary_email_address_id);
        if (at < 0) return fail(c.sim, 422, "form_param_value_invalid", "primary_email_address_id must belong to the user.", "primary_email_address_id");
        u.emails.unshift(...u.emails.splice(at, 1));
      }
      for (const k of ["first_name", "last_name", "username", "external_id", "public_metadata", "private_metadata", "unsafe_metadata"]) if (b[k] !== undefined) u[k] = b[k];
      u.updated_at = c.sim.clock;
      event(c.sim, "user.updated", userOut(u));
      return { status: 200, body: userOut(u) };
    }),
  ],
  [
    "PATCH",
    "/v1/users/:id/metadata",
    withUser((c, u) => {
      // Merges at the top level; a null value removes that key.
      for (const k of ["public_metadata", "private_metadata", "unsafe_metadata"]) if (c.b?.[k]) mergeMeta(u[k], c.b[k]);
      u.updated_at = c.sim.clock;
      event(c.sim, "user.updated", userOut(u));
      return { status: 200, body: userOut(u) };
    }),
  ],
  ["POST", "/v1/users/:id/ban", setBanned(true)],
  ["POST", "/v1/users/:id/unban", setBanned(false)],
  [
    "DELETE",
    "/v1/users/:id",
    withUser((c, u) => {
      delete c.sim.table("users")[u.id];
      for (const m of Object.values(c.sim.table("memberships"))) if (m.user === u.id) delete c.sim.table("memberships")[m.id];
      event(c.sim, "user.deleted", { object: "user", id: u.id, deleted: true });
      return { status: 200, body: { object: "user", id: u.id, deleted: true } };
    }),
  ],

  // Organizations
  [
    "GET",
    "/v1/organizations",
    (c) => {
      const query = String(c.q.query ?? "").toLowerCase();
      const rows = Object.values(c.sim.table("organizations")).filter((o) => !query || `${o.name} ${o.slug}`.toLowerCase().includes(query));
      return { status: 200, body: { data: page(c, rows).map((o) => orgOut(c.sim, o)), total_count: rows.length } };
    },
  ],
  [
    "POST",
    "/v1/organizations",
    (c) => {
      const b = c.b ?? {};
      if (!String(b.name ?? "").trim()) return fail(c.sim, 422, "form_param_missing", "name must be included.", "name");
      const creator = b.created_by ? c.sim.get("users", b.created_by) : undefined;
      if (b.created_by && !creator) return fail(c.sim, 422, "form_param_value_invalid", "created_by must be an existing user.", "created_by");
      const slug = b.slug ?? slugify(b.name);
      if (Object.values(c.sim.table("organizations")).some((o) => o.slug === slug)) return fail(c.sim, 422, "form_identifier_exists", "That slug is taken. Please try another.", "slug");
      const o = c.sim.put("organizations", { id: id(c.sim, "org"), name: b.name, slug, created_by: b.created_by ?? null, public_metadata: b.public_metadata ?? {}, private_metadata: b.private_metadata ?? {}, max_allowed_memberships: b.max_allowed_memberships ?? 0, created_at: c.sim.clock, updated_at: c.sim.clock });
      // The creator becomes the first admin, as in Clerk.
      if (creator) c.sim.put("memberships", { id: id(c.sim, "orgmem"), org: o.id, user: creator.id, role: "org:admin", public_metadata: {}, created_at: c.sim.clock, updated_at: c.sim.clock });
      event(c.sim, "organization.created", orgOut(c.sim, o));
      return { status: 200, body: orgOut(c.sim, o) };
    },
  ],
  ["GET", "/v1/organizations/:org", withOrg((c, o) => ({ status: 200, body: orgOut(c.sim, o) }))],
  [
    "PATCH",
    "/v1/organizations/:org",
    withOrg((c, o) => {
      for (const k of ["name", "slug", "max_allowed_memberships", "public_metadata", "private_metadata"]) if (c.b?.[k] !== undefined) o[k] = c.b[k];
      o.updated_at = c.sim.clock;
      event(c.sim, "organization.updated", orgOut(c.sim, o));
      return { status: 200, body: orgOut(c.sim, o) };
    }),
  ],
  [
    "DELETE",
    "/v1/organizations/:org",
    withOrg((c, o) => {
      delete c.sim.table("organizations")[o.id];
      for (const m of Object.values(c.sim.table("memberships"))) if (m.org === o.id) delete c.sim.table("memberships")[m.id];
      event(c.sim, "organization.deleted", { object: "organization", id: o.id, deleted: true });
      return { status: 200, body: { object: "organization", id: o.id, deleted: true } };
    }),
  ],
  [
    "GET",
    "/v1/organizations/:org/memberships",
    withOrg((c, o) => {
      const rows = Object.values(c.sim.table("memberships")).filter((m) => m.org === o.id);
      return { status: 200, body: { data: page(c, rows).map((m) => membershipOut(c.sim, m)), total_count: rows.length } };
    }),
  ],
  [
    "POST",
    "/v1/organizations/:org/memberships",
    withOrg((c, o) => {
      const u = c.sim.get("users", c.b?.user_id);
      if (!u) return fail(c.sim, 422, "form_param_value_invalid", "user_id must be an existing user.", "user_id");
      if (!ROLES.includes(c.b?.role)) return fail(c.sim, 422, "form_param_value_invalid", `role must be one of ${ROLES.join(", ")}.`, "role");
      if (membership(c, o, u.id)) return fail(c.sim, 422, "already_a_member_in_organization", "User is already a member of this organization.", "user_id");
      const count = Object.values(c.sim.table("memberships")).filter((m) => m.org === o.id).length;
      if (o.max_allowed_memberships && count >= o.max_allowed_memberships) return fail(c.sim, 403, "organization_membership_quota_exceeded", "You have reached your limit of organization memberships.");
      const m = c.sim.put("memberships", { id: id(c.sim, "orgmem"), org: o.id, user: u.id, role: c.b.role, public_metadata: {}, created_at: c.sim.clock, updated_at: c.sim.clock });
      event(c.sim, "organizationMembership.created", membershipOut(c.sim, m));
      return { status: 200, body: membershipOut(c.sim, m) };
    }),
  ],
  [
    "PATCH",
    "/v1/organizations/:org/memberships/:user",
    withOrg((c, o, p) => {
      const m = membership(c, o, p.user);
      if (!m) return notFound(c.sim);
      if (!ROLES.includes(c.b?.role)) return fail(c.sim, 422, "form_param_value_invalid", `role must be one of ${ROLES.join(", ")}.`, "role");
      const admins = Object.values(c.sim.table("memberships")).filter((x) => x.org === o.id && x.role === "org:admin");
      if (m.role === "org:admin" && c.b.role !== "org:admin" && admins.length === 1) return fail(c.sim, 403, "organization_minimum_permissions_needed", "There has to be at least one organization member with the administrator role.");
      m.role = c.b.role;
      m.updated_at = c.sim.clock;
      event(c.sim, "organizationMembership.updated", membershipOut(c.sim, m));
      return { status: 200, body: membershipOut(c.sim, m) };
    }),
  ],
  [
    "DELETE",
    "/v1/organizations/:org/memberships/:user",
    withOrg((c, o, p) => {
      const m = membership(c, o, p.user);
      if (!m) return notFound(c.sim);
      const out = membershipOut(c.sim, m);
      delete c.sim.table("memberships")[m.id];
      event(c.sim, "organizationMembership.deleted", out);
      return { status: 200, body: out };
    }),
  ],

  // Invitations
  [
    "POST",
    "/v1/invitations",
    (c) => {
      const email = String(c.b?.email_address ?? "").toLowerCase();
      if (!EMAIL.test(email)) return fail(c.sim, 422, "form_param_format_invalid", "email_address must be a valid email address.", "email_address");
      if (emailTaken(c.sim, email)) return fail(c.sim, 422, "form_identifier_exists", "That email address is taken. Please try another.", "email_address");
      if (!c.b?.ignore_existing && Object.values(c.sim.table("invitations")).some((i) => i.email === email && i.status === "pending")) return fail(c.sim, 422, "duplicate_record", `There are already pending invitations for the following email addresses: ${email}`, "email_address");
      const inv = c.sim.put("invitations", { id: id(c.sim, "inv"), email, public_metadata: c.b?.public_metadata ?? {}, status: "pending", expires_at: c.sim.clock + 30 * 864e5, created_at: c.sim.clock, updated_at: c.sim.clock });
      event(c.sim, "invitation.created", invitationOut(inv));
      return { status: 200, body: invitationOut(inv) };
    },
  ],
  [
    "GET",
    "/v1/invitations",
    (c) => {
      const rows = Object.values(c.sim.table("invitations")).filter((i) => !c.q.status || i.status === c.q.status);
      return { status: 200, body: { data: page(c, rows).map(invitationOut), total_count: rows.length } };
    },
  ],
  [
    "POST",
    "/v1/invitations/:id/revoke",
    (c, p) => {
      const inv = c.sim.get("invitations", p.id);
      if (!inv) return notFound(c.sim);
      if (inv.status !== "pending") return fail(c.sim, 400, "invitation_already_revoked", "This invitation has already been revoked or accepted.");
      inv.status = "revoked";
      inv.updated_at = c.sim.clock;
      event(c.sim, "invitation.revoked", invitationOut(inv));
      return { status: 200, body: invitationOut(inv) };
    },
  ],
];

// ---------- scenarios ----------

function seedUser(sim: Sim, first: string, last: string, email: string, meta: Obj = {}) {
  sim.clock += 3_600_000;
  return sim.put("users", { id: id(sim, "user"), seq: sim.next("seq"), emails: [{ id: id(sim, "idn"), email }], first_name: first, last_name: last, public_metadata: meta, private_metadata: {}, unsafe_metadata: {}, banned: false, created_at: sim.clock, updated_at: sim.clock });
}

export const clerk: Vendor = {
  name: "clerk",
  title: "Clerk",
  defaultPort: 4024,
  connect: (url) => `createClerkClient({ secretKey: "sk_test_understudy", apiUrl: "${url}" })`,
  parseBody(raw, type) {
    if (!raw) return {};
    return type.includes("json") ? JSON.parse(raw) : decodeForm(raw);
  },
  async handle(req, sim) {
    if (!/^Bearer sk_(test|live)_\w+/.test(String(req.headers.authorization ?? ""))) return json(fail(sim, 401, "authentication_invalid", "Unauthorized request"));
    return json((await dispatch(routes, req.method, req.path, { req, sim, b: req.body, q: decodeForm(req.query) })) ?? notFound(sim));
  },
  pageParam: { name: "limit", default: 10 },
  rateLimit: { requests: 100, perMs: 10_000, status: 429, note: "Clerk's Backend API limit, 100 requests per 10 seconds" },
  rejected(status, sim) {
    if (status === 401) return json(fail(sim, 401, "authentication_invalid", "Unauthorized request"));
    if (status === 429) return { ...fail(sim, 429, "too_many_requests", "Too many requests, please try again later."), headers: { "content-type": "application/json", "retry-after": "10" } };
    return json(fail(sim, status, "internal_clerk_error", "Oops, an unexpected error occurred"));
  },
  scenarios: {
    empty: { description: "No users or organizations.", load() {} },
    saas: {
      description: "Harbor Labs' app: 4 users (one on the pro plan, one banned), an organization with an admin and a member, and a pending invitation.",
      load(sim) {
        const ada = seedUser(sim, "Ada", "Park", "ada@harbor.example", { plan: "pro" });
        const ben = seedUser(sim, "Ben", "Ortiz", "ben@harbor.example", { plan: "free" });
        seedUser(sim, "Cleo", "Hart", "cleo@lumen.example", { plan: "free" });
        seedUser(sim, "Spam", "Bot", "spam@bots.example").banned = true;
        const org = sim.put("organizations", { id: id(sim, "org"), name: "Harbor Labs", slug: "harbor-labs", created_by: ada.id, public_metadata: { tier: "team" }, private_metadata: {}, max_allowed_memberships: 5, created_at: sim.clock, updated_at: sim.clock });
        sim.put("memberships", { id: id(sim, "orgmem"), org: org.id, user: ada.id, role: "org:admin", public_metadata: {}, created_at: sim.clock, updated_at: sim.clock });
        sim.put("memberships", { id: id(sim, "orgmem"), org: org.id, user: ben.id, role: "org:member", public_metadata: {}, created_at: sim.clock, updated_at: sim.clock });
        sim.put("invitations", { id: id(sim, "inv"), email: "dev@harbor.example", public_metadata: {}, status: "pending", expires_at: sim.clock + 30 * 864e5, created_at: sim.clock, updated_at: sim.clock });
      },
    },
  },
};
