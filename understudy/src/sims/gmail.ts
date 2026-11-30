// A local, stateful stand-in for the Gmail API (v1), written from Google's public reference.
// Mail is never delivered: sent messages land in SENT and in the event log. Incoming mail is
// added with users.messages.insert (or a scenario), as a test would play the other side.
// Point the official client at it with gmail({ version: "v1", auth, rootUrl: "<base>/" }).
import { createHash } from "node:crypto";
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

type C = { req: Req; sim: Sim; b: Json; q: URLSearchParams };
type Obj = Record<string, Json>;
type Header = { name: string; value: string };

const SYSTEM_LABELS = ["INBOX", "SENT", "DRAFT", "UNREAD", "STARRED", "IMPORTANT", "TRASH", "SPAM", "CATEGORY_PERSONAL", "CATEGORY_UPDATES"];

function gerr(code: number, message: string, reason: string, status: string): Res {
  return { status: code, body: { error: { code, message, errors: [{ message, domain: "global", reason }], status } } };
}
const notFound = () => gerr(404, "Requested entity was not found.", "notFound", "NOT_FOUND");
const invalid = (message: string) => gerr(400, message, "invalidArgument", "INVALID_ARGUMENT");
const needRaw = () => invalid("'raw' RFC822 payload message string or uploading message via /upload/* URL required");

const hexId = (sim: Sim, salt: string) => createHash("sha1").update(`${sim.seed}:gmail:${salt}:${sim.next(`id:${salt}`)}`).digest("hex").slice(0, 16);
const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64url");
const fromB64url = (s: string) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

// ---------- RFC 822 ----------

function decodeBody(text: string, encoding: string) {
  const enc = encoding.toLowerCase();
  if (enc === "base64") return Buffer.from(text.replace(/\s+/g, ""), "base64").toString("utf8");
  if (enc === "quoted-printable") return text.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(Number.parseInt(h, 16)));
  return text;
}

function splitMessage(raw: string): { headers: Header[]; body: string } {
  const at = raw.search(/\r?\n\r?\n/);
  const head = at < 0 ? raw : raw.slice(0, at);
  const body = at < 0 ? "" : raw.slice(at).replace(/^\r?\n\r?\n/, "");
  const headers: Header[] = [];
  for (const line of head.split(/\r?\n/)) {
    if (/^\s/.test(line) && headers.length) headers[headers.length - 1].value += ` ${line.trim()}`;
    else {
      const i = line.indexOf(":");
      if (i > 0) headers.push({ name: line.slice(0, i).trim(), value: line.slice(i + 1).trim() });
    }
  }
  return { headers, body };
}

const header = (headers: Header[], name: string) => headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;

/** Parse a raw RFC 822 message into headers plus its text and HTML parts. */
function parseMail(raw: string) {
  const { headers, body } = splitMessage(raw);
  let text = "";
  let html = "";
  const walk = (hs: Header[], b: string) => {
    const type = header(hs, "content-type") ?? "text/plain";
    const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
    if (/^multipart\//i.test(type) && boundary) {
      for (const part of b.split(`--${boundary}`).slice(1)) {
        if (part.startsWith("--")) break;
        const p = splitMessage(part.replace(/^\r?\n/, ""));
        walk(p.headers, p.body);
      }
      return;
    }
    const decoded = decodeBody(b, header(hs, "content-transfer-encoding") ?? "7bit").replace(/\r?\n$/, "");
    if (/^text\/html/i.test(type)) html ||= decoded;
    else if (/^text\//i.test(type)) text ||= decoded;
  };
  walk(headers, body);
  return { headers, text, html };
}

const addresses = (v?: string) =>
  (v ?? "")
    .split(",")
    .map((a) => (/<([^>]+)>/.exec(a)?.[1] ?? a).trim().toLowerCase())
    .filter(Boolean);

// ---------- records ----------

const account = (sim: Sim) => Object.values(sim.table("account"))[0];

function payload(m: Obj): Obj {
  const part = (mimeType: string, data: string, partId: string) => ({ partId, mimeType, filename: "", headers: [{ name: "Content-Type", value: `${mimeType}; charset="UTF-8"` }], body: { size: Buffer.byteLength(data), data: b64url(data) } });
  if (m.html && m.text) return { partId: "", mimeType: "multipart/alternative", filename: "", headers: m.headers, body: { size: 0 }, parts: [part("text/plain", m.text, "0"), part("text/html", m.html, "1")] };
  const data = m.html || m.text || "";
  return { partId: "", mimeType: m.html ? "text/html" : "text/plain", filename: "", headers: m.headers, body: { size: Buffer.byteLength(data), data: b64url(data) } };
}

function messageOut(m: Obj, format = "full", metadataHeaders: string[] = []): Obj {
  const base = { id: m.id, threadId: m.threadId, labelIds: m.labelIds, snippet: m.snippet, historyId: String(m.historyId), internalDate: String(m.internalDate), sizeEstimate: m.raw.length };
  if (format === "minimal") return base;
  if (format === "raw") return { ...base, raw: b64url(m.raw) };
  if (format === "metadata") {
    const want = metadataHeaders.map((h) => h.toLowerCase());
    return { ...base, payload: { mimeType: m.html && m.text ? "multipart/alternative" : "text/plain", headers: want.length ? m.headers.filter((h: Header) => want.includes(h.name.toLowerCase())) : m.headers } };
  }
  return { ...base, payload: payload(m) };
}

function store(sim: Sim, raw: string, labelIds: string[], threadId?: string): Obj {
  const parsed = parseMail(raw);
  if (!header(parsed.headers, "message-id")) parsed.headers.push({ name: "Message-ID", value: `<${hexId(sim, "mid")}@understudy.local>` });
  const replyTo = header(parsed.headers, "in-reply-to") ?? header(parsed.headers, "references")?.split(/\s+/).pop();
  const parent = replyTo ? Object.values(sim.table("messages")).find((x) => header(x.headers, "message-id") === replyTo) : undefined;
  const id = hexId(sim, "msg");
  const snippetSource = parsed.text || parsed.html.replace(/<[^>]+>/g, " ");
  return sim.put("messages", {
    id,
    threadId: threadId ?? parent?.threadId ?? id,
    labelIds,
    headers: parsed.headers,
    text: parsed.text,
    html: parsed.html,
    raw,
    snippet: snippetSource.replace(/\s+/g, " ").trim().slice(0, 140),
    internalDate: Date.parse(header(parsed.headers, "date") ?? "") || sim.clock,
    historyId: sim.next("history") + 1000,
  });
}

// ---------- search ----------

function matchesQuery(m: Obj, q: string, sim: Sim): boolean {
  const hv = (n: string) => (header(m.headers, n) ?? "").toLowerCase();
  for (const t of q.match(/-?\w+:"[^"]*"|-?\w+:\S+|"[^"]*"|\S+/g) ?? []) {
    const neg = t.startsWith("-");
    const tok = neg ? t.slice(1) : t;
    const mm = /^(\w+):"?([^"]*)"?$/.exec(tok);
    const [key, val] = mm ? [mm[1].toLowerCase(), mm[2].toLowerCase()] : ["", tok.replace(/"/g, "").toLowerCase()];
    let hit: boolean;
    if (key === "from") hit = hv("from").includes(val);
    else if (key === "to") hit = `${hv("to")} ${hv("cc")} ${hv("bcc")}`.includes(val);
    else if (key === "subject") hit = hv("subject").includes(val);
    else if (key === "label") hit = m.labelIds.some((l: string) => l.toLowerCase() === val || sim.get("labels", l)?.name.toLowerCase() === val);
    else if (key === "in") hit = val === "anywhere" || m.labelIds.includes(val.toUpperCase());
    else if (key === "is") hit = val === "read" ? !m.labelIds.includes("UNREAD") : m.labelIds.includes(val.toUpperCase());
    else if (key === "after") hit = m.internalDate >= Date.parse(val.replace(/\//g, "-"));
    else if (key === "before") hit = m.internalDate < Date.parse(val.replace(/\//g, "-"));
    else if (key === "newer_than" || key === "older_than") {
      const n = /^(\d+)([dmy])$/.exec(val);
      const span = n ? Number(n[1]) * { d: 864e5, m: 30 * 864e5, y: 365 * 864e5 }[n[2] as "d"] : 0;
      hit = key === "newer_than" ? m.internalDate >= sim.clock - span : m.internalDate < sim.clock - span;
    } else hit = `${hv("subject")} ${hv("from")} ${m.text} ${m.html}`.toLowerCase().includes(val);
    if (hit === neg) return false;
  }
  return true;
}

/** Trash and spam stay out of results unless asked for, as in Gmail. */
const visible = (m: Obj, q: string, includeSpamTrash: boolean) => includeSpamTrash || /\bin:(trash|spam|anywhere)\b/i.test(q) || (!m.labelIds.includes("TRASH") && !m.labelIds.includes("SPAM"));

function page<T>(c: C, rows: T[]): { rows: T[]; next?: string } {
  const size = Math.min(Number(c.q.get("maxResults") ?? 100) || 100, 500);
  const start = Number(c.q.get("pageToken") ?? 0) || 0;
  return { rows: rows.slice(start, start + size), next: start + size < rows.length ? String(start + size) : undefined };
}

// ---------- routes ----------

function guardUser(c: C, userId: string): Res | undefined {
  const me = account(c.sim);
  if (userId !== "me" && userId.toLowerCase() !== me.emailAddress) return gerr(403, `Delegation denied for ${me.emailAddress}`, "forbidden", "PERMISSION_DENIED");
  return undefined;
}

function badLabels(c: C, ids: Json): Res | undefined {
  for (const id of ids ?? []) if (!SYSTEM_LABELS.includes(id) && !c.sim.get("labels", id)) return invalid(`Invalid label: ${id}`);
  return undefined;
}

function relabel(m: Obj, add: string[] = [], remove: string[] = []) {
  m.labelIds = [...new Set([...m.labelIds.filter((l: string) => !remove.includes(l)), ...add])];
}

function sendRaw(c: C, raw: string | undefined, threadId?: string): Res {
  if (!raw) return needRaw();
  const text = fromB64url(raw);
  const { headers } = splitMessage(text);
  if (![header(headers, "to"), header(headers, "cc"), header(headers, "bcc")].flatMap((v) => addresses(v)).length) return invalid("Recipient address required");
  // Gmail sets From to the authenticated account when the message doesn't name one.
  const m = store(c.sim, header(headers, "from") ? text : `From: ${account(c.sim).emailAddress}\r\n${text}`, ["SENT"], threadId);
  c.sim.emit("message.sent", { id: m.id, threadId: m.threadId, from: header(m.headers, "from"), to: addresses(header(m.headers, "to")), cc: addresses(header(m.headers, "cc")), subject: header(m.headers, "subject") ?? "", text: m.text });
  return { status: 200, body: { id: m.id, threadId: m.threadId, labelIds: m.labelIds } };
}

/** A route that checks the user id and finds the message first. */
function withMessage(fn: (c: C, m: Obj) => Res) {
  return (c: C, p: Record<string, string>) => {
    const bad = guardUser(c, p.user);
    if (bad) return bad;
    const m = c.sim.get("messages", p.id);
    return m ? fn(c, m) : notFound();
  };
}

const U = "/gmail/v1/users/:user";

const routes: Route<C>[] = [
  [
    "GET",
    `${U}/profile`,
    (c, p) => {
      const bad = guardUser(c, p.user);
      if (bad) return bad;
      const msgs = Object.values(c.sim.table("messages"));
      return { status: 200, body: { emailAddress: account(c.sim).emailAddress, messagesTotal: msgs.length, threadsTotal: new Set(msgs.map((m) => m.threadId)).size, historyId: String(1000 + (c.sim.counters.history ?? 0)) } };
    },
  ],
  [
    "GET",
    `${U}/messages`,
    (c, p) => {
      const bad = guardUser(c, p.user);
      if (bad) return bad;
      const q = c.q.get("q") ?? "";
      const labels = c.q.getAll("labelIds");
      const rows = Object.values(c.sim.table("messages"))
        .filter((m) => visible(m, q, c.q.get("includeSpamTrash") === "true") && labels.every((l) => m.labelIds.includes(l)) && matchesQuery(m, q, c.sim))
        .sort((a, b) => b.internalDate - a.internalDate);
      const { rows: slice, next } = page(c, rows);
      return { status: 200, body: { ...(slice.length ? { messages: slice.map((m) => ({ id: m.id, threadId: m.threadId })) } : {}), ...(next ? { nextPageToken: next } : {}), resultSizeEstimate: rows.length } };
    },
  ],
  ["POST", `${U}/messages/send`, (c, p) => guardUser(c, p.user) ?? sendRaw(c, c.b.raw, c.b.threadId)],
  [
    "POST",
    `${U}/messages`,
    (c, p) => {
      // users.messages.insert: put a message straight into the mailbox, as if it arrived.
      const bad = guardUser(c, p.user) ?? badLabels(c, c.b.labelIds);
      if (bad) return bad;
      if (!c.b.raw) return needRaw();
      const m = store(c.sim, fromB64url(c.b.raw), c.b.labelIds ?? [], c.b.threadId);
      return { status: 200, body: { id: m.id, threadId: m.threadId, labelIds: m.labelIds } };
    },
  ],
  [
    "POST",
    `${U}/messages/batchModify`,
    (c, p) => {
      const bad = guardUser(c, p.user) ?? badLabels(c, [...(c.b.addLabelIds ?? []), ...(c.b.removeLabelIds ?? [])]);
      if (bad) return bad;
      for (const id of c.b.ids ?? []) {
        const m = c.sim.get("messages", id);
        if (m) relabel(m, c.b.addLabelIds, c.b.removeLabelIds);
      }
      return { status: 204, body: "" };
    },
  ],
  [
    "GET",
    `${U}/messages/:id`,
    withMessage((c, m) => {
      const format = c.q.get("format") ?? "full";
      if (!["full", "metadata", "minimal", "raw"].includes(format)) return invalid(`Invalid value for "format": ${format}`);
      return { status: 200, body: messageOut(m, format, c.q.getAll("metadataHeaders")) };
    }),
  ],
  [
    "POST",
    `${U}/messages/:id/modify`,
    withMessage((c, m) => {
      const bad = badLabels(c, [...(c.b.addLabelIds ?? []), ...(c.b.removeLabelIds ?? [])]);
      if (bad) return bad;
      relabel(m, c.b.addLabelIds, c.b.removeLabelIds);
      return { status: 200, body: messageOut(m, "minimal") };
    }),
  ],
  [
    "POST",
    `${U}/messages/:id/trash`,
    withMessage((_c, m) => {
      relabel(m, ["TRASH"], ["INBOX"]);
      return { status: 200, body: messageOut(m, "minimal") };
    }),
  ],
  [
    "POST",
    `${U}/messages/:id/untrash`,
    withMessage((_c, m) => {
      relabel(m, m.labelIds.includes("SENT") ? [] : ["INBOX"], ["TRASH"]);
      return { status: 200, body: messageOut(m, "minimal") };
    }),
  ],
  [
    "DELETE",
    `${U}/messages/:id`,
    withMessage((c, m) => {
      delete c.sim.table("messages")[m.id];
      return { status: 204, body: "" };
    }),
  ],

  // Threads
  [
    "GET",
    `${U}/threads`,
    (c, p) => {
      const bad = guardUser(c, p.user);
      if (bad) return bad;
      const q = c.q.get("q") ?? "";
      const byThread = new Map<string, Obj[]>();
      for (const m of Object.values(c.sim.table("messages")).filter((x) => visible(x, q, false) && matchesQuery(x, q, c.sim))) byThread.set(m.threadId, [...(byThread.get(m.threadId) ?? []), m]);
      const threads = [...byThread.entries()]
        .map(([id, ms]) => ({ id, snippet: ms.at(-1)!.snippet, historyId: String(Math.max(...ms.map((m) => m.historyId))), last: Math.max(...ms.map((m) => m.internalDate)) }))
        .sort((a, b) => b.last - a.last);
      const { rows, next } = page(c, threads);
      return { status: 200, body: { ...(rows.length ? { threads: rows.map(({ last: _l, ...t }) => t) } : {}), ...(next ? { nextPageToken: next } : {}), resultSizeEstimate: threads.length } };
    },
  ],
  [
    "GET",
    `${U}/threads/:id`,
    (c, p) => {
      const bad = guardUser(c, p.user);
      if (bad) return bad;
      const ms = Object.values(c.sim.table("messages"))
        .filter((m) => m.threadId === p.id)
        .sort((a, b) => a.internalDate - b.internalDate);
      if (!ms.length) return notFound();
      return { status: 200, body: { id: p.id, historyId: String(Math.max(...ms.map((m) => m.historyId))), messages: ms.map((m) => messageOut(m, c.q.get("format") ?? "full")) } };
    },
  ],

  // Labels
  [
    "GET",
    `${U}/labels`,
    (c, p) => {
      const bad = guardUser(c, p.user);
      if (bad) return bad;
      const system = SYSTEM_LABELS.map((id) => ({ id, name: id, type: "system" }));
      const user = Object.values(c.sim.table("labels")).map((l) => ({ id: l.id, name: l.name, type: "user", messageListVisibility: "show", labelListVisibility: "labelShow" }));
      return { status: 200, body: { labels: [...system, ...user] } };
    },
  ],
  [
    "POST",
    `${U}/labels`,
    (c, p) => {
      const bad = guardUser(c, p.user);
      if (bad) return bad;
      const name = String(c.b.name ?? "").trim();
      if (!name) return invalid("Invalid label name");
      if (SYSTEM_LABELS.includes(name.toUpperCase()) || Object.values(c.sim.table("labels")).some((l) => l.name.toLowerCase() === name.toLowerCase())) return gerr(409, "Label name exists or conflicts", "duplicate", "ALREADY_EXISTS");
      const l = c.sim.put("labels", { id: `Label_${c.sim.next("label")}`, name });
      return { status: 200, body: { id: l.id, name: l.name, type: "user", messageListVisibility: "show", labelListVisibility: "labelShow" } };
    },
  ],
  [
    "DELETE",
    `${U}/labels/:id`,
    (c, p) => {
      const bad = guardUser(c, p.user);
      if (bad) return bad;
      if (SYSTEM_LABELS.includes(p.id)) return invalid("Invalid delete request");
      if (!c.sim.get("labels", p.id)) return notFound();
      delete c.sim.table("labels")[p.id];
      for (const m of Object.values(c.sim.table("messages"))) relabel(m, [], [p.id]);
      return { status: 204, body: "" };
    },
  ],

  // Drafts
  [
    "POST",
    `${U}/drafts`,
    (c, p) => {
      const bad = guardUser(c, p.user);
      if (bad) return bad;
      if (!c.b.message?.raw) return invalid("Missing draft message");
      const raw = fromB64url(c.b.message.raw);
      const m = store(c.sim, header(splitMessage(raw).headers, "from") ? raw : `From: ${account(c.sim).emailAddress}\r\n${raw}`, ["DRAFT"], c.b.message.threadId);
      const d = c.sim.put("drafts", { id: `r${hexId(c.sim, "draft")}`, messageId: m.id });
      return { status: 200, body: { id: d.id, message: { id: m.id, threadId: m.threadId, labelIds: m.labelIds } } };
    },
  ],
  [
    "GET",
    `${U}/drafts`,
    (c, p) => {
      const bad = guardUser(c, p.user);
      if (bad) return bad;
      const rows = Object.values(c.sim.table("drafts")).map((d) => ({ id: d.id, message: { id: d.messageId, threadId: c.sim.get("messages", d.messageId)?.threadId } }));
      return { status: 200, body: { ...(rows.length ? { drafts: rows } : {}), resultSizeEstimate: rows.length } };
    },
  ],
  [
    "POST",
    `${U}/drafts/send`,
    (c, p) => {
      const bad = guardUser(c, p.user);
      if (bad) return bad;
      const d = c.sim.get("drafts", c.b.id);
      if (!d) return notFound();
      const m = c.sim.get("messages", d.messageId);
      delete c.sim.table("drafts")[d.id];
      delete c.sim.table("messages")[m.id];
      return sendRaw(c, b64url(m.raw), m.threadId);
    },
  ],
];

// ---------- scenarios ----------

function arrive(sim: Sim, from: string, subject: string, text: string, extra: { labels?: string[]; inReplyTo?: string; messageId?: string } = {}) {
  sim.clock += 1_800_000;
  const lines = [`From: ${from}`, `To: ${account(sim).emailAddress}`, `Subject: ${subject}`, `Date: ${new Date(sim.clock).toUTCString()}`, `Message-ID: ${extra.messageId ?? `<${hexId(sim, "mid")}@mail.example>`}`, ...(extra.inReplyTo ? [`In-Reply-To: ${extra.inReplyTo}`] : []), "Content-Type: text/plain; charset=UTF-8"];
  return store(sim, `${lines.join("\r\n")}\r\n\r\n${text}`, extra.labels ?? ["INBOX", "UNREAD"]);
}

export const gmail: Vendor = {
  name: "gmail",
  title: "Gmail",
  defaultPort: 4021,
  connect: (url) => `gmail({ version: "v1", auth: oauthClient, rootUrl: "${url}/" })`,
  parseBody(raw) {
    return raw ? JSON.parse(raw) : {};
  },
  async handle(req, sim) {
    if (!/^Bearer\s+\S+/.test(String(req.headers.authorization ?? ""))) return gerr(401, "Request is missing required authentication credential. Expected OAuth 2 access token, login cookie or other valid authentication credential.", "required", "UNAUTHENTICATED");
    return (await dispatch(routes, req.method, req.path, { req, sim, b: req.body ?? {}, q: req.query })) ?? notFound();
  },
  pageParam: { name: "maxResults", default: 100 },
  rateLimit: { requests: 250, perMs: 1000, status: 429, note: "Gmail's per-user quota, counted as one unit a request (250 a second)" },
  rejected(status) {
    if (status === 401) return gerr(401, "Invalid Credentials", "authError", "UNAUTHENTICATED");
    if (status === 429) return gerr(429, "User-rate limit exceeded.", "rateLimitExceeded", "RESOURCE_EXHAUSTED");
    return gerr(status, "Backend Error", "backendError", status >= 500 ? "UNAVAILABLE" : "INVALID_ARGUMENT");
  },
  scenarios: {
    empty: {
      description: "An empty mailbox for agent@harbor.example.",
      load(sim) {
        sim.put("account", { id: "me", emailAddress: "agent@harbor.example" });
      },
    },
    inbox: {
      description: "agent@harbor.example's inbox: a customer complaint, a two-message thread with a teammate, a newsletter, a starred invoice, and a message in spam.",
      load(sim) {
        sim.put("account", { id: "me", emailAddress: "agent@harbor.example" });
        sim.put("labels", { id: "Label_1", name: "Customers" });
        sim.counters.label = 1;
        arrive(sim, "Priya Shah <priya@northwind.example>", "CSV export keeps timing out", "Hi, our 60 MB export fails every time. Can you help? Order 1042.", { labels: ["INBOX", "UNREAD", "Label_1"] });
        arrive(sim, "Ben Ortiz <ben@harbor.example>", "on-call this weekend", "Can you cover Saturday?", { messageId: "<oncall-1@harbor.example>" });
        arrive(sim, "Ben Ortiz <ben@harbor.example>", "Re: on-call this weekend", "Never mind, Cleo swapped with me.", { inReplyTo: "<oncall-1@harbor.example>" });
        arrive(sim, "Product Digest <digest@news.example>", "This week in product", "Five launches you missed.", { labels: ["INBOX", "CATEGORY_UPDATES"] });
        arrive(sim, "Billing <billing@vendor.example>", "Invoice INV-2207 for January", "Amount due: $1,240.00. Due 2026-01-15.", { labels: ["INBOX", "STARRED", "IMPORTANT"] });
        arrive(sim, "Prize Desk <winner@lottery.example>", "You won!!!", "Claim your prize now.", { labels: ["SPAM"] });
      },
    },
  },
};
