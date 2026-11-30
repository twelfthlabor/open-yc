// A local, stateful stand-in for Jira Cloud's REST API (v3), written from Atlassian's public
// reference, with a JQL parser for /search/jql. Descriptions and comments use the Atlassian
// Document Format, as v3 requires. Point jira.js at it with
// createCloudClient({ host: "<base>", auth: { type: "basic", email, apiToken } }).
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

type C = { req: Req; sim: Sim; b: Json; q: URLSearchParams; base: string };
type Obj = Record<string, Json>;
type Order = { get: (i: Obj) => Json; dir: number };

const fail = (status: number, messages: string[], errors: Obj = {}): Res => ({ status, body: { errorMessages: messages, errors } });
const noIssue = () => fail(404, ["Issue does not exist or you do not have permission to see it."]);
const iso = (ms: number) => new Date(ms).toISOString().replace("Z", "+0000");

const STATUS_CATEGORIES: Record<string, Obj> = {
  new: { id: 2, key: "new", colorName: "blue-gray", name: "To Do" },
  indeterminate: { id: 4, key: "indeterminate", colorName: "yellow", name: "In Progress" },
  done: { id: 3, key: "done", colorName: "green", name: "Done" },
};
const STATUSES = [
  { id: "10000", name: "To Do", category: "new", transition: "11" },
  { id: "3", name: "In Progress", category: "indeterminate", transition: "21" },
  { id: "10001", name: "Done", category: "done", transition: "31" },
];
const PRIORITIES = ["Highest", "High", "Medium", "Low", "Lowest"].map((name, i) => ({ id: String(i + 1), name }));
const TYPES = [
  { id: "10001", name: "Task", subtask: false, hierarchyLevel: 0 },
  { id: "10002", name: "Bug", subtask: false, hierarchyLevel: 0 },
  { id: "10003", name: "Story", subtask: false, hierarchyLevel: 0 },
  { id: "10004", name: "Epic", subtask: false, hierarchyLevel: 1 },
  { id: "10005", name: "Subtask", subtask: true, hierarchyLevel: -1 },
];

// ---------- ADF ----------

const adf = (text: string): Obj => ({ type: "doc", version: 1, content: text.split("\n\n").map((p) => ({ type: "paragraph", content: p ? [{ type: "text", text: p }] : [] })) });

function adfText(node: Json): string {
  if (!node || typeof node !== "object") return "";
  if (node.type === "text") return String(node.text ?? "");
  const inner = (node.content ?? []).map(adfText);
  return node.type === "doc" ? inner.join("\n\n") : inner.join("");
}

const isAdf = (v: Json) => v && typeof v === "object" && v.type === "doc" && v.version === 1 && Array.isArray(v.content);

// ---------- views ----------

const userOut = (c: { base: string }, u: Obj | undefined) =>
  u ? { self: `${c.base}/rest/api/3/user?accountId=${u.accountId}`, accountId: u.accountId, accountType: "atlassian", emailAddress: u.emailAddress, displayName: u.displayName, active: true, timeZone: "UTC", avatarUrls: {} } : null;

const statusOut = (c: C, s: (typeof STATUSES)[number]) => ({ self: `${c.base}/rest/api/3/status/${s.id}`, id: s.id, name: s.name, description: "", iconUrl: "", statusCategory: { self: `${c.base}/rest/api/3/statuscategory/${STATUS_CATEGORIES[s.category].id}`, ...STATUS_CATEGORIES[s.category] } });
const typeOut = (c: C, t: (typeof TYPES)[number]) => ({ self: `${c.base}/rest/api/3/issuetype/${t.id}`, id: t.id, name: t.name, description: "", iconUrl: "", subtask: t.subtask, hierarchyLevel: t.hierarchyLevel });
const priorityOut = (c: C, p: (typeof PRIORITIES)[number]) => ({ self: `${c.base}/rest/api/3/priority/${p.id}`, id: p.id, name: p.name, iconUrl: "" });
const projectOut = (c: C, p: Obj) => ({ self: `${c.base}/rest/api/3/project/${p.id}`, id: p.id, key: p.key, name: p.name, projectTypeKey: "software", simplified: true, style: "next-gen", isPrivate: false, avatarUrls: {}, lead: userOut(c, c.sim.get("users", p.lead)) });

const comments = (sim: Sim, i: Obj) => Object.values(sim.table("comments")).filter((x) => x.issue === i.id);
const commentOut = (c: C, x: Obj) => ({ self: `${c.base}/rest/api/3/issue/${x.issue}/comment/${x.id}`, id: x.id, author: userOut(c, c.sim.get("users", x.author)), updateAuthor: userOut(c, c.sim.get("users", x.author)), body: x.body, created: iso(x.created), updated: iso(x.created), jsdPublic: true });

function allFields(c: C, i: Obj): Obj {
  const parent = i.parent ? c.sim.get("issues", i.parent) : undefined;
  const cs = comments(c.sim, i);
  return {
    summary: i.summary,
    description: i.description,
    issuetype: typeOut(c, TYPES.find((t) => t.id === i.type)!),
    project: projectOut(c, c.sim.get("projects", i.project)),
    status: statusOut(c, STATUSES.find((s) => s.id === i.status)!),
    statuscategorychangedate: iso(i.updated),
    priority: priorityOut(c, PRIORITIES.find((p) => p.id === i.priority)!),
    assignee: userOut(c, c.sim.get("users", i.assignee)),
    reporter: userOut(c, c.sim.get("users", i.reporter)),
    creator: userOut(c, c.sim.get("users", i.reporter)),
    labels: i.labels,
    created: iso(i.created),
    updated: iso(i.updated),
    duedate: i.duedate,
    resolution: i.resolution ? { self: `${c.base}/rest/api/3/resolution/10000`, id: "10000", name: i.resolution, description: "" } : null,
    resolutiondate: i.resolutiondate ? iso(i.resolutiondate) : null,
    parent: parent ? { id: parent.id, key: parent.key, self: `${c.base}/rest/api/3/issue/${parent.id}`, fields: { summary: parent.summary } } : undefined,
    subtasks: Object.values(c.sim.table("issues"))
      .filter((x) => x.parent === i.id)
      .map((x) => ({ id: x.id, key: x.key, self: `${c.base}/rest/api/3/issue/${x.id}` })),
    comment: { comments: cs.map((x) => commentOut(c, x)), maxResults: 5000, total: cs.length, startAt: 0 },
  };
}

/** Apply the `fields` parameter: names, "*all", "*navigable" and "-name" exclusions. */
function issueOut(c: C, i: Obj, fields: string[] | undefined, defaults: "all" | "id"): Obj {
  const base = { id: i.id, key: i.key, self: `${c.base}/rest/api/3/issue/${i.id}` };
  const all = allFields(c, i);
  // /search/jql returns only issue ids unless fields are asked for, as Jira Cloud does.
  if (!fields?.length && defaults === "id") return { id: i.id };
  let keys = new Set<string>();
  for (const f of fields?.length ? fields : ["*all"]) {
    if (f === "*all") Object.keys(all).forEach((k) => keys.add(k));
    else if (f === "*navigable") Object.keys(all).filter((k) => k !== "comment").forEach((k) => keys.add(k));
    else if (f.startsWith("-")) keys = new Set([...keys].filter((k) => k !== f.slice(1)));
    else if (f in all) keys.add(f);
  }
  return { ...base, fields: Object.fromEntries([...keys].filter((k) => all[k] !== undefined).map((k) => [k, all[k]])) };
}

const findIssue = (c: C, ref: string) => c.sim.get("issues", ref) ?? Object.values(c.sim.table("issues")).find((i) => i.key === ref.toUpperCase());

function me(c: C) {
  const auth = String(c.req.headers.authorization ?? "");
  const email = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString().split(":")[0] : "";
  return Object.values(c.sim.table("users")).find((u) => u.emailAddress === email) ?? Object.values(c.sim.table("users"))[0];
}

// ---------- JQL ----------

type Tok = { t: "str" | "word" | "op" | "(" | ")" | ","; v: string };
type Pred = (i: Obj) => boolean;
class JqlError extends Error {}

function lexJql(q: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < q.length) {
    const ch = q[i];
    if (/\s/.test(ch)) i++;
    else if (ch === '"' || ch === "'") {
      let s = "";
      i++;
      while (i < q.length && q[i] !== ch) {
        if (q[i] === "\\" && i + 1 < q.length) i++;
        s += q[i++];
      }
      if (i >= q.length) throw new JqlError("Error in the JQL Query: The quoted string has not been completed.");
      i++;
      out.push({ t: "str", v: s });
    } else if (ch === "(" || ch === ")" || ch === ",") {
      out.push({ t: ch, v: ch });
      i++;
    } else {
      const op = /^(!=|!~|<=|>=|=|~|<|>)/.exec(q.slice(i));
      const w = op ? undefined : /^[^\s()=!<>~,"']+/.exec(q.slice(i));
      if (!op && !w) throw new JqlError(`Error in the JQL Query: The character '${ch}' is a reserved JQL character.`);
      out.push({ t: op ? "op" : "word", v: (op ?? w)![0] });
      i += (op ?? w)![0].length;
    }
  }
  return out;
}

const FIELDS = ["project", "key", "issuekey", "id", "summary", "description", "text", "status", "statuscategory", "assignee", "reporter", "priority", "labels", "type", "issuetype", "created", "createddate", "updated", "updateddate", "duedate", "resolution", "resolutiondate", "parent"];
const DATE_FIELDS = ["created", "createddate", "updated", "updateddate", "duedate", "resolutiondate"];

function relDate(v: string, now: number): number {
  const rel = /^([+-]?)(\d+)([mhdw])$/i.exec(v);
  if (rel) return now + (rel[1] === "-" ? -1 : 1) * Number(rel[2]) * { m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[rel[3].toLowerCase() as "m"];
  const t = Date.parse(v.replace(/\//g, "-"));
  if (Number.isNaN(t)) throw new JqlError(`Error in the JQL Query: Date value '${v}' is invalid.`);
  return t;
}

function getter(c: C, field: string): (i: Obj) => Json {
  switch (field) {
    case "project":
      return (i) => [c.sim.get("projects", i.project).key, c.sim.get("projects", i.project).name, i.project];
    case "key":
    case "issuekey":
      return (i) => i.key;
    case "id":
      return (i) => i.id;
    case "summary":
      return (i) => i.summary;
    case "description":
      return (i) => adfText(i.description);
    case "text":
      return (i) => `${i.summary} ${adfText(i.description)} ${comments(c.sim, i).map((x) => adfText(x.body)).join(" ")}`;
    case "status":
      return (i) => {
        const s = STATUSES.find((x) => x.id === i.status)!;
        return [s.name, s.id];
      };
    case "statuscategory":
      return (i) => STATUS_CATEGORIES[STATUSES.find((x) => x.id === i.status)!.category].name;
    case "assignee":
    case "reporter":
      return (i) => {
        const u = c.sim.get("users", i[field]);
        return u ? [u.accountId, u.emailAddress, u.displayName] : null;
      };
    case "priority":
      return (i) => PRIORITIES.find((x) => x.id === i.priority)!.name;
    case "labels":
      return (i) => (i.labels.length ? i.labels : null);
    case "type":
    case "issuetype":
      return (i) => TYPES.find((x) => x.id === i.type)!.name;
    case "created":
    case "createddate":
      return (i) => i.created;
    case "updated":
    case "updateddate":
      return (i) => i.updated;
    case "duedate":
      return (i) => (i.duedate ? Date.parse(i.duedate) : null);
    case "resolution":
      return (i) => i.resolution ?? null;
    case "resolutiondate":
      return (i) => i.resolutiondate ?? null;
    default:
      return (i) => (i.parent ? [c.sim.get("issues", i.parent).key, i.parent] : null);
  }
}

function compileJql(c: C, jql: string): { pred: Pred; order: Order[] } {
  const toks = lexJql(jql);
  let p = 0;
  const now = c.sim.clock;
  const isWord = (v: string) => toks[p]?.t === "word" && toks[p].v.toLowerCase() === v;
  const fieldName = () => {
    const t = toks[p++];
    if (!t || t.t !== "word") throw new JqlError(`Error in the JQL Query: Expecting a field name but got '${t?.v ?? "the end"}'.`);
    if (!FIELDS.includes(t.v.toLowerCase())) throw new JqlError(`Field '${t.v}' does not exist or you do not have permission to view it.`);
    return { raw: t.v, name: t.v.toLowerCase() };
  };
  const value = (): string | null => {
    const t = toks[p++];
    if (!t) throw new JqlError("Error in the JQL Query: Expecting a value but got the end of the query.");
    if (t.t === "str") return t.v;
    if (t.t !== "word") throw new JqlError(`Error in the JQL Query: Expecting a value but got '${t.v}'.`);
    if (toks[p]?.t === "(") {
      p++;
      if (toks[p++]?.t !== ")") throw new JqlError(`Error in the JQL Query: Expecting ')' after ${t.v}(.`);
      const fn = t.v.toLowerCase();
      if (fn === "currentuser") return me(c).accountId;
      if (fn === "now") return new Date(now).toISOString();
      if (fn === "startofday") return new Date(Math.floor(now / 864e5) * 864e5).toISOString();
      if (fn === "endofday") return new Date(Math.floor(now / 864e5) * 864e5 + 864e5 - 1).toISOString();
      throw new JqlError(`Error in the JQL Query: Unable to find JQL function '${t.v}()'.`);
    }
    return /^(empty|null)$/i.test(t.v) ? null : t.v;
  };
  const eq = (actual: Json, want: string | null) => (want === null ? actual === null || actual === undefined : [actual].flat().some((a) => String(a).toLowerCase() === want.toLowerCase()));
  const clause = (): Pred => {
    const f = fieldName();
    const get = getter(c, f.name);
    if (isWord("is")) {
      p++;
      const neg = isWord("not");
      if (neg) p++;
      if (value() !== null) throw new JqlError("Error in the JQL Query: The operator 'is' only supports EMPTY or NULL.");
      return (i) => eq(get(i), null) !== neg;
    }
    const negIn = isWord("not") && toks[p + 1]?.v.toLowerCase() === "in";
    if (negIn) p++;
    if (isWord("in")) {
      p++;
      if (toks[p++]?.t !== "(") throw new JqlError("Error in the JQL Query: Expecting '(' after IN.");
      const list: (string | null)[] = [];
      while (toks[p] && toks[p].t !== ")") {
        list.push(value());
        if (toks[p]?.t === ",") p++;
      }
      p++;
      return (i) => list.some((v) => eq(get(i), v)) !== negIn;
    }
    const op = toks[p++];
    if (op?.t !== "op") throw new JqlError(`Error in the JQL Query: Expecting operator but got '${op?.v ?? "the end"}'.`);
    const v = value();
    if (op.v === "~" || op.v === "!~") {
      if (!["summary", "description", "text"].includes(f.name)) throw new JqlError(`The operator '${op.v}' is not supported by the '${f.raw}' field.`);
      const words = String(v).toLowerCase().replace(/[*?]/g, "").split(/\s+/).filter(Boolean);
      return (i) => words.every((w) => String(get(i)).toLowerCase().includes(w)) !== (op.v === "!~");
    }
    if (op.v === "=") return (i) => eq(get(i), v);
    if (op.v === "!=") return (i) => get(i) !== null && !eq(get(i), v);
    if (f.name === "priority") {
      const rank = (n: Json) => PRIORITIES.findIndex((x) => x.name.toLowerCase() === String(n).toLowerCase());
      const w = rank(v);
      return (i) => {
        const r = rank(get(i));
        return op.v === "<" ? r > w : op.v === "<=" ? r >= w : op.v === ">" ? r < w : r <= w;
      };
    }
    if (!DATE_FIELDS.includes(f.name)) throw new JqlError(`The operator '${op.v}' is not supported by the '${f.raw}' field.`);
    const at = relDate(String(v), now);
    return (i) => {
      const a = get(i);
      if (a === null) return false;
      return op.v === "<" ? a < at : op.v === "<=" ? a <= at : op.v === ">" ? a > at : a >= at;
    };
  };
  const not = (): Pred => {
    if (isWord("not")) {
      p++;
      const inner = not();
      return (i) => !inner(i);
    }
    if (toks[p]?.t === "(") {
      p++;
      const inner = or();
      if (toks[p++]?.t !== ")") throw new JqlError("Error in the JQL Query: Expecting ')' but got the end of the query.");
      return inner;
    }
    return clause();
  };
  const chain = (next: () => Pred, kw: string, join: (a: boolean, b: boolean) => boolean) => (): Pred => {
    let left = next();
    while (isWord(kw)) {
      p++;
      const r = next();
      const l = left;
      left = (i) => join(l(i), r(i));
    }
    return left;
  };
  const and = chain(not, "and", (a, b) => a && b);
  const or = chain(and, "or", (a, b) => a || b);
  const pred: Pred = toks.length && !isWord("order") ? or() : () => true;
  const order: Order[] = [];
  if (isWord("order")) {
    p++;
    if (!isWord("by")) throw new JqlError("Error in the JQL Query: Expecting 'BY' after 'ORDER'.");
    p++;
    while (toks[p]) {
      const f = fieldName();
      let dir = DATE_FIELDS.includes(f.name) ? -1 : 1;
      if (isWord("asc") || isWord("desc")) dir = toks[p++].v.toLowerCase() === "asc" ? 1 : -1;
      order.push({ get: getter(c, f.name), dir });
      if (toks[p]?.t === ",") p++;
    }
  }
  if (p < toks.length) throw new JqlError(`Error in the JQL Query: Expecting either 'OR' or 'AND' but got '${toks[p].v}'.`);
  return { pred, order };
}

// ---------- writes ----------

function applyFields(c: C, i: Obj, f: Obj, creating: boolean): Obj | undefined {
  const errors: Obj = {};
  if (creating || "summary" in f) {
    if (!String(f.summary ?? "").trim()) errors.summary = "You must specify a summary of the issue.";
    else if (String(f.summary).length > 255) errors.summary = "Summary must be less than 255 characters.";
  }
  // v3 takes rich text as ADF only; a plain string is the most common mistake.
  if ("description" in f && f.description !== null && !isAdf(f.description)) errors.description = "Operation value must be an Atlassian Document (see the Atlassian Document Format)";
  if (f.priority && !PRIORITIES.some((x) => x.id === f.priority.id || x.name === f.priority.name)) errors.priority = "The priority selected is invalid.";
  if (f.assignee?.accountId && !c.sim.get("users", f.assignee.accountId)) errors.assignee = `User '${f.assignee.accountId}' cannot be assigned issues.`;
  if (f.labels && (!Array.isArray(f.labels) || f.labels.some((l: Json) => typeof l !== "string" || /\s/.test(l)))) errors.labels = "The label must not contain spaces.";
  if (f.duedate && !/^\d{4}-\d{2}-\d{2}$/.test(f.duedate)) errors.duedate = `Error parsing date string: ${f.duedate}`;
  if (Object.keys(errors).length) return errors;
  if ("summary" in f) i.summary = String(f.summary);
  if ("description" in f) i.description = f.description;
  if (f.priority) i.priority = PRIORITIES.find((x) => x.id === f.priority.id || x.name === f.priority.name)!.id;
  if ("assignee" in f) i.assignee = f.assignee?.accountId ?? null;
  if (f.labels) i.labels = f.labels;
  if ("duedate" in f) i.duedate = f.duedate;
  return undefined;
}

function emit(c: C, type: string, i: Obj, extra: Obj = {}) {
  const issue = { id: i.id, key: i.key, fields: { summary: i.summary, status: STATUSES.find((s) => s.id === i.status)!.name } };
  c.sim.emit(type, { webhookEvent: type, timestamp: c.sim.clock, issue, user: userOut(c, me(c)), ...extra }, c.sim.forwards.map((url) => ({ url, headers: () => ({}) })));
}

// ---------- routes ----------

const R = "/rest/api/3";

function searchResult(c: C, input: Obj): Res {
  let compiled: ReturnType<typeof compileJql>;
  try {
    compiled = compileJql(c, String(input.jql ?? ""));
  } catch (e) {
    return fail(400, [(e as Error).message]);
  }
  const order: Order[] = compiled.order.length ? compiled.order : [{ get: (i) => i.created, dir: -1 }];
  const rows = Object.values(c.sim.table("issues"))
    .filter(compiled.pred)
    .sort((a, b) => {
      for (const o of order) {
        const x = [o.get(a)].flat()[0];
        const y = [o.get(b)].flat()[0];
        if (x === y) continue;
        if (x === null || x === undefined) return 1;
        if (y === null || y === undefined) return -1;
        return (x < y ? -1 : 1) * o.dir;
      }
      return 0;
    });
  const max = Math.min(Number(input.maxResults ?? 50) || 50, 5000);
  const start = input.nextPageToken ? Number(Buffer.from(String(input.nextPageToken), "base64").toString()) || 0 : 0;
  const more = start + max < rows.length;
  const fields = input.fields === undefined ? undefined : Array.isArray(input.fields) ? input.fields : String(input.fields).split(",");
  return { status: 200, body: { issues: rows.slice(start, start + max).map((i) => issueOut(c, i, fields, "id")), isLast: !more, ...(more ? { nextPageToken: Buffer.from(String(start + max)).toString("base64") } : {}) } };
}

/** A route that finds the issue (by id or key) first. */
function withIssue(fn: (c: C, i: Obj) => Res) {
  return (c: C, p: Record<string, string>) => {
    const i = findIssue(c, p.ref);
    return i ? fn(c, i) : noIssue();
  };
}

const routes: Route<C>[] = [
  ["GET", `${R}/myself`, (c) => ({ status: 200, body: { ...userOut(c, me(c)), groups: { size: 1, items: [] }, applicationRoles: { size: 1, items: [] } } })],
  [
    "GET",
    `${R}/user/search`,
    (c) => {
      const q = (c.q.get("query") ?? "").toLowerCase();
      return { status: 200, body: Object.values(c.sim.table("users")).filter((u) => !q || `${u.displayName} ${u.emailAddress}`.toLowerCase().includes(q)).map((u) => userOut(c, u)) };
    },
  ],
  [
    "GET",
    `${R}/project/search`,
    (c) => {
      const all = Object.values(c.sim.table("projects"));
      const start = Number(c.q.get("startAt") ?? 0) || 0;
      const max = Number(c.q.get("maxResults") ?? 50) || 50;
      return { status: 200, body: { self: `${c.base}${R}/project/search`, maxResults: max, startAt: start, total: all.length, isLast: start + max >= all.length, values: all.slice(start, start + max).map((p) => projectOut(c, p)) } };
    },
  ],
  [
    "GET",
    `${R}/project/:ref`,
    (c, p) => {
      const pr = c.sim.get("projects", p.ref) ?? Object.values(c.sim.table("projects")).find((x) => x.key === p.ref.toUpperCase());
      return pr ? { status: 200, body: { ...projectOut(c, pr), issueTypes: TYPES.map((t) => typeOut(c, t)) } } : fail(404, [`No project could be found with key '${p.ref}'.`]);
    },
  ],
  ["GET", `${R}/priority`, (c) => ({ status: 200, body: PRIORITIES.map((x) => priorityOut(c, x)) })],
  [
    "GET",
    `${R}/search/jql`,
    (c) => {
      const fields = c.q.getAll("fields").flatMap((f) => f.split(","));
      return searchResult(c, { jql: c.q.get("jql"), maxResults: c.q.get("maxResults"), nextPageToken: c.q.get("nextPageToken"), fields: fields.length ? fields : undefined });
    },
  ],
  ["POST", `${R}/search/jql`, (c) => searchResult(c, c.b ?? {})],
  [
    "POST",
    `${R}/issue`,
    (c) => {
      const f = c.b?.fields ?? {};
      const errors: Obj = {};
      const project = f.project && (c.sim.get("projects", f.project.id) ?? Object.values(c.sim.table("projects")).find((x) => x.key === String(f.project.key ?? "").toUpperCase()));
      if (!project) errors.project = "valid project is required";
      const type = f.issuetype && TYPES.find((t) => t.id === f.issuetype.id || t.name.toLowerCase() === String(f.issuetype.name ?? "").toLowerCase());
      if (!type) errors.issuetype = "valid issue type is required";
      const parent = f.parent ? findIssue(c, f.parent.key ?? f.parent.id ?? "") : undefined;
      if (f.parent && !parent) errors.parent = "Could not find issue by id or key.";
      else if (type?.subtask && !parent) errors.parent = "Subtasks must have a parent issue.";
      if (Object.keys(errors).length) return fail(400, [], errors);
      const i: Obj = { id: "", key: "", project: project.id, type: type.id, status: "10000", priority: "3", summary: "", description: null, assignee: null, reporter: me(c).accountId, labels: [], duedate: null, parent: parent?.id ?? null, created: c.sim.clock, updated: c.sim.clock, resolution: null, resolutiondate: null };
      const bad = applyFields(c, i, f, true);
      if (bad) return fail(400, [], bad);
      // Only a valid issue takes the next key, as in Jira.
      i.id = String(10_000 + c.sim.next("issue_id"));
      i.key = `${project.key}-${c.sim.next(`issue:${project.key}`)}`;
      c.sim.put("issues", i);
      emit(c, "jira:issue_created", i);
      return { status: 201, body: { id: i.id, key: i.key, self: `${c.base}${R}/issue/${i.id}` } };
    },
  ],
  [
    // v2 takes plain-text descriptions; jira.js sends string descriptions here.
    "POST",
    "/rest/api/2/issue",
    (c, p) => {
      const f = c.b?.fields ?? {};
      const fields = typeof f.description === "string" ? { ...f, description: adf(f.description) } : f;
      return routes.find(([m, pattern]) => m === "POST" && pattern === `${R}/issue`)![2]({ ...c, b: { ...c.b, fields } }, p);
    },
  ],
  [
    "GET",
    `${R}/issue/:ref`,
    withIssue((c, i) => {
      const fields = c.q.getAll("fields").flatMap((f) => f.split(",")).filter(Boolean);
      return { status: 200, body: { expand: "renderedFields,names,schema,transitions,operations,editmeta,changelog", ...issueOut(c, i, fields.length ? fields : undefined, "all") } };
    }),
  ],
  [
    "PUT",
    `${R}/issue/:ref`,
    withIssue((c, i) => {
      const bad = applyFields(c, i, c.b?.fields ?? {}, false);
      if (bad) return fail(400, [], bad);
      for (const op of c.b?.update?.labels ?? []) {
        if (op.add && !i.labels.includes(op.add)) i.labels.push(op.add);
        if (op.remove) i.labels = i.labels.filter((l: string) => l !== op.remove);
        if (op.set) i.labels = op.set;
      }
      for (const op of c.b?.update?.comment ?? []) if (op.add?.body) c.sim.put("comments", { id: String(10_000 + c.sim.next("comment")), issue: i.id, author: me(c).accountId, body: op.add.body, created: c.sim.clock });
      i.updated = c.sim.clock;
      emit(c, "jira:issue_updated", i);
      return { status: 204, body: "" };
    }),
  ],
  [
    "DELETE",
    `${R}/issue/:ref`,
    withIssue((c, i) => {
      const subs = Object.values(c.sim.table("issues")).filter((x) => x.parent === i.id);
      if (subs.length && c.q.get("deleteSubtasks") !== "true") return fail(400, ["The issue has subtasks. To delete the issue, set deleteSubtasks to true."]);
      for (const s of subs) delete c.sim.table("issues")[s.id];
      delete c.sim.table("issues")[i.id];
      emit(c, "jira:issue_deleted", i);
      return { status: 204, body: "" };
    }),
  ],
  [
    "GET",
    `${R}/issue/:ref/transitions`,
    withIssue((c, i) => ({
      status: 200,
      body: { expand: "transitions", transitions: STATUSES.filter((s) => s.id !== i.status).map((s) => ({ id: s.transition, name: s.name, to: statusOut(c, s), hasScreen: false, isGlobal: true, isInitial: false, isAvailable: true, isConditional: false, isLooped: false })) },
    })),
  ],
  [
    "POST",
    `${R}/issue/:ref/transitions`,
    withIssue((c, i) => {
      const target = STATUSES.find((s) => s.transition === String(c.b?.transition?.id) && s.id !== i.status);
      if (!target) return fail(400, [`Transition id '${c.b?.transition?.id}' is not valid for this issue.`]);
      const from = STATUSES.find((s) => s.id === i.status)!;
      const done = target.category === "done";
      i.status = target.id;
      i.resolution = done ? (c.b?.fields?.resolution?.name ?? "Done") : null;
      i.resolutiondate = done ? c.sim.clock : null;
      i.updated = c.sim.clock;
      emit(c, "jira:issue_updated", i, { changelog: { items: [{ field: "status", fromString: from.name, toString: target.name }] } });
      return { status: 204, body: "" };
    }),
  ],
  [
    "PUT",
    `${R}/issue/:ref/assignee`,
    withIssue((c, i) => {
      const id = c.b?.accountId;
      if (id && id !== "-1" && !c.sim.get("users", id)) return fail(400, [], { assignee: `User '${id}' cannot be assigned issues.` });
      i.assignee = id && id !== "-1" ? id : null;
      i.updated = c.sim.clock;
      emit(c, "jira:issue_updated", i);
      return { status: 204, body: "" };
    }),
  ],
  [
    "GET",
    `${R}/issue/:ref/comment`,
    withIssue((c, i) => {
      const all = comments(c.sim, i);
      return { status: 200, body: { startAt: 0, maxResults: 5000, total: all.length, comments: all.map((x) => commentOut(c, x)) } };
    }),
  ],
  [
    "POST",
    `${R}/issue/:ref/comment`,
    withIssue((c, i) => {
      if (!isAdf(c.b?.body)) return fail(400, [], { comment: "Comment body is not valid! Operation value must be an Atlassian Document (see the Atlassian Document Format)" });
      const x = c.sim.put("comments", { id: String(10_000 + c.sim.next("comment")), issue: i.id, author: me(c).accountId, body: c.b.body, created: c.sim.clock });
      i.updated = c.sim.clock;
      emit(c, "comment_created", i, { comment: { id: x.id, body: x.body } });
      return { status: 201, body: commentOut(c, x) };
    }),
  ],
];

// ---------- scenarios ----------

function seedUsers(sim: Sim) {
  return [
    ["Understudy Agent", "agent@harbor.example"],
    ["Ada Park", "ada@harbor.example"],
    ["Ben Ortiz", "ben@harbor.example"],
  ].map(([displayName, emailAddress], n) => {
    const accountId = `712020:0000${n + 1}-understudy-${displayName.split(" ")[0].toLowerCase()}`;
    return sim.put("users", { id: accountId, accountId, displayName, emailAddress });
  });
}

export const jira: Vendor = {
  name: "jira",
  title: "Jira",
  defaultPort: 4023,
  connect: (url) => `createCloudClient({ host: "${url}", auth: { type: "basic", email: "agent@harbor.example", apiToken: "understudy" } })`,
  parseBody(raw) {
    return raw ? JSON.parse(raw) : {};
  },
  async handle(req, sim) {
    if (!/^(Basic|Bearer)\s+\S+/.test(String(req.headers.authorization ?? ""))) return fail(401, ["You are not authenticated. Authentication required to perform this operation."]);
    const c: C = { req, sim, b: req.body, q: req.query, base: `http://${String(req.headers.host ?? `127.0.0.1:${sim.port}`)}` };
    return (await dispatch(routes, req.method, req.path, c)) ?? fail(404, ["Not found."]);
  },
  pageParam: { name: "maxResults", default: 50 },
  rateLimit: { requests: 100, perMs: 1000, status: 429, note: "about 100 requests per second, Jira Cloud's burst limit" },
  rejected(status) {
    if (status === 401) return fail(401, ["Client must be authenticated to access this resource."]);
    if (status === 429) return { status, body: { errorMessages: ["Rate limit exceeded."], errors: {} }, headers: { "retry-after": "5" } };
    return fail(status, ["Internal server error"]);
  },
  scenarios: {
    empty: {
      description: "One empty software project, OPS, and three people.",
      load(sim) {
        const [agent] = seedUsers(sim);
        sim.put("projects", { id: "10000", key: "OPS", name: "Operations", lead: agent.accountId });
      },
    },
    sprint: {
      description: "Harbor Labs: an OPS project with 5 issues across To Do, In Progress and Done (priorities, labels, due dates, a sub-task, a comment) and a WEB project with one bug.",
      load(sim) {
        const [agent, ada, ben] = seedUsers(sim);
        sim.put("projects", { id: "10000", key: "OPS", name: "Operations", lead: ada.accountId });
        sim.put("projects", { id: "10001", key: "WEB", name: "Website", lead: ben.accountId });
        const make = (key: string, project: string, summary: string, type: string, status: string, priority: string, assignee: Obj | null, labels: string[], extra: Obj = {}) => {
          sim.clock += 3_600_000;
          const done = status === "10001";
          return sim.put("issues", { id: String(10_000 + sim.next("issue_id")), key: `${key}-${sim.next(`issue:${key}`)}`, project, type, status, priority, summary, description: adf(extra.text ?? `${summary}.`), assignee: assignee?.accountId ?? null, reporter: ada.accountId, labels, duedate: extra.due ?? null, parent: extra.parent ?? null, created: sim.clock, updated: sim.clock, resolution: done ? "Done" : null, resolutiondate: done ? sim.clock : null });
        };
        const outage = make("OPS", "10000", "CSV export times out over 50 MB", "10002", "3", "2", ben, ["customer", "export"], { text: "Northwind's 60 MB export hits the 30s gateway timeout.", due: "2026-01-05" });
        make("OPS", "10000", "Stream export rows instead of buffering", "10005", "10000", "3", ben, ["export"], { parent: outage.id });
        make("OPS", "10000", "Rotate the staging database password", "10001", "10000", "2", agent, ["security"], { due: "2026-01-02" });
        make("OPS", "10000", "SSO redirect drops the state param", "10002", "10001", "1", ada, ["sso"]);
        make("OPS", "10000", "Document the on-call rota", "10001", "10000", "4", null, []);
        make("WEB", "10001", "Pricing page shows the old annual price", "10002", "10000", "3", null, ["pricing"]);
        sim.put("comments", { id: "10001", issue: outage.id, author: ben.accountId, body: adf("Reproduced with a 60 MB file. Streaming fixes it."), created: sim.clock });
      },
    },
  },
};
