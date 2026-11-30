// A local, stateful stand-in for Linear's GraphQL API, written from Linear's public API docs.
// Queries are parsed with the reference `graphql` parser and resolved over the simulator's state,
// so the official SDK's own documents (fragments, aliases, variables) work unchanged. Fields the
// simulator doesn't model resolve to null. Point the SDK at it with
// new LinearClient({ apiKey: "lin_api_x", apiUrl: "<base>/graphql" }).
import { createHash } from "node:crypto";
import { Kind, parse, type DocumentNode, type FieldNode, type FragmentDefinitionNode, type SelectionSetNode, type ValueNode } from "graphql";
import { hmacHex, type Json, type Req, type Res, type Sim, type Vendor } from "../core/sim.ts";

/** Signing secret for `--forward linear=URL` deliveries (Linear-Signature). */
export const LINEAR_WEBHOOK_SECRET = "lin_wh_understudy_signing_secret";

class GqlError extends Error {
  type: string;
  status: number;
  constructor(type: string, message: string, status = 400) {
    super(message);
    this.type = type;
    this.status = status;
  }
}

const inputError = (message: string) => new GqlError("invalid input", message);
const notFound = (what: string) => new GqlError("invalid input", `${what} not found`);

function uuid(sim: Sim) {
  const h = createHash("sha1").update(`${sim.seed}:linear:${sim.next("uuid")}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const iso = (sim: Sim) => new Date(sim.clock).toISOString();
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
const PRIORITY_LABELS = ["No priority", "Urgent", "High", "Medium", "Low"];

type Obj = Record<string, Json>;

// ---------- views: records as GraphQL objects, relations resolved lazily ----------

function connection(rows: Obj[], args: Json = {}): Obj {
  let list = rows;
  if (args.filter) list = list.filter((r) => matches(r, args.filter));
  const order = args.orderBy === "updatedAt" ? "updatedAt" : "createdAt";
  list = [...list].sort((a, b) => (a[order] < b[order] ? 1 : a[order] > b[order] ? -1 : 0));
  let start = 0;
  if (args.after) {
    const i = list.findIndex((r) => r.id === args.after);
    if (i < 0) throw inputError("Invalid cursor");
    start = i + 1;
  }
  const first = args.first ?? args.last ?? 50;
  if (first < 0 || first > 250) throw inputError("first must be between 0 and 250");
  const nodes = list.slice(start, start + first);
  return {
    __typename: "Connection",
    nodes,
    edges: nodes.map((n) => ({ node: n, cursor: n.id })),
    pageInfo: { __typename: "PageInfo", hasNextPage: start + first < list.length, hasPreviousPage: start > 0, startCursor: nodes[0]?.id ?? null, endCursor: nodes.at(-1)?.id ?? null },
  };
}

const org = (sim: Sim) => Object.values(sim.table("organization"))[0];
const viewerId = (sim: Sim) => org(sim).viewerId;
const stateView = (s: Obj): Obj => ({ __typename: "WorkflowState", ...s });
const labelView = (l: Obj): Obj => ({ __typename: "IssueLabel", ...l });

function userView(sim: Sim, u: Obj): Obj {
  return {
    __typename: "User",
    ...u,
    displayName: u.displayName ?? u.name.split(" ")[0].toLowerCase(),
    isMe: u.id === viewerId(sim),
    assignedIssues: (a: Json) => connection(issuesFor(sim, (i) => i.assigneeId === u.id), a),
    teams: (a: Json) => connection(Object.values(sim.table("teams")).map((t) => teamView(sim, t)), a),
  };
}

function teamView(sim: Sim, t: Obj): Obj {
  return {
    __typename: "Team",
    ...t,
    issues: (a: Json) => connection(issuesFor(sim, (i) => i.teamId === t.id), a),
    states: (a: Json) => connection(statesFor(sim, t.id), a),
    labels: (a: Json) => connection(Object.values(sim.table("labels")).map(labelView), a),
    members: (a: Json) => connection(Object.values(sim.table("users")).map((u) => userView(sim, u)), a),
  };
}

function statesFor(sim: Sim, teamId: string) {
  return Object.values(sim.table("states"))
    .filter((s) => s.teamId === teamId)
    .sort((a, b) => a.position - b.position)
    .map(stateView);
}

function issueView(sim: Sim, i: Obj): Obj {
  return {
    __typename: "Issue",
    ...i,
    priorityLabel: PRIORITY_LABELS[i.priority],
    url: `https://linear.app/${org(sim).urlKey}/issue/${i.identifier}/${slug(i.title)}`,
    branchName: `${org(sim).urlKey}/${i.identifier.toLowerCase()}-${slug(i.title)}`.slice(0, 80),
    team: teamView(sim, sim.get("teams", i.teamId)),
    state: stateView(sim.get("states", i.stateId)),
    assignee: i.assigneeId ? userView(sim, sim.get("users", i.assigneeId)) : null,
    creator: i.creatorId ? userView(sim, sim.get("users", i.creatorId)) : null,
    project: i.projectId ? projectView(sim, sim.get("projects", i.projectId)) : null,
    parent: i.parentId ? issueView(sim, sim.get("issues", i.parentId)) : null,
    labels: (a: Json) => connection(i.labelIds.map((id: string) => labelView(sim.get("labels", id))), a),
    children: (a: Json) => connection(issuesFor(sim, (x) => x.parentId === i.id), a),
    comments: (a: Json) => connection(Object.values(sim.table("comments")).filter((c) => c.issueId === i.id).map((c) => commentView(sim, c)), a),
  };
}

function commentView(sim: Sim, c: Obj): Obj {
  const issue = sim.get("issues", c.issueId);
  return { __typename: "Comment", ...c, user: userView(sim, sim.get("users", c.userId)), issue: issueView(sim, issue), url: `https://linear.app/${org(sim).urlKey}/issue/${issue.identifier}#comment-${c.id.slice(0, 8)}` };
}

function projectView(sim: Sim, p: Obj): Obj {
  return { __typename: "Project", ...p, issues: (a: Json) => connection(issuesFor(sim, (i) => i.projectId === p.id), a), lead: p.leadId ? userView(sim, sim.get("users", p.leadId)) : null };
}

function issuesFor(sim: Sim, pred: (i: Obj) => boolean, includeArchived = false) {
  return Object.values(sim.table("issues"))
    .filter((i) => (includeArchived || (!i.archivedAt && !i.trashed)) && pred(i))
    .map((i) => issueView(sim, i));
}

// ---------- filters ----------

const COMPARATORS = new Set(["eq", "neq", "in", "nin", "lt", "lte", "gt", "gte", "contains", "containsIgnoreCase", "notContains", "startsWith", "endsWith", "null"]);

function compare(v: Json, cond: Obj): boolean {
  const s = typeof v === "string" ? v : String(v ?? "");
  const checks: Record<string, (want: Json) => boolean> = {
    eq: (w) => v === w,
    neq: (w) => v !== w,
    in: (w) => w.includes(v),
    nin: (w) => !w.includes(v),
    lt: (w) => v < w,
    lte: (w) => v <= w,
    gt: (w) => v > w,
    gte: (w) => v >= w,
    contains: (w) => s.includes(w),
    containsIgnoreCase: (w) => s.toLowerCase().includes(String(w).toLowerCase()),
    notContains: (w) => !s.includes(w),
    startsWith: (w) => s.startsWith(w),
    endsWith: (w) => s.endsWith(w),
    null: (w) => (v === null || v === undefined) === w,
  };
  return Object.entries(cond).every(([op, want]) => checks[op](want));
}

function matches(obj: Obj, filter: Obj): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    if (cond === undefined || cond === null) continue;
    if (key === "and") {
      if (!(cond as Obj[]).every((f) => matches(obj, f))) return false;
      continue;
    }
    if (key === "or") {
      if (!(cond as Obj[]).some((f) => matches(obj, f))) return false;
      continue;
    }
    let v = obj[key];
    if (typeof v === "function") v = v({ first: 250 }).nodes;
    if (Object.keys(cond).every((k) => COMPARATORS.has(k))) {
      if (!compare(v, cond)) return false;
      continue;
    }
    if (Array.isArray(v)) {
      const { some, every, ...rest } = cond as Obj;
      if (some && !v.some((x) => matches(x, some))) return false;
      if (every && !v.every((x) => matches(x, every))) return false;
      if (Object.keys(rest).length && !v.some((x) => matches(x, rest))) return false;
      continue;
    }
    if (v === null || v === undefined) {
      if ((cond as Obj).null === true) continue;
      return false;
    }
    if (!matches(v, cond)) return false;
  }
  return true;
}

// ---------- events ----------

function webhook(sim: Sim, type: string, action: string, data: Obj) {
  const body = { action, type, data, url: data.url ?? null, createdAt: iso(sim), organizationId: org(sim).id, webhookTimestamp: Date.now(), webhookId: "understudy-webhook" };
  sim.emit(
    `${type}.${action}`,
    body,
    sim.forwards.map((url) => ({ url, headers: (raw: string) => ({ "linear-signature": hmacHex(LINEAR_WEBHOOK_SECRET, raw), "linear-delivery": uuid(sim), "linear-event": type }) })),
  );
}

/** A flat, JSON-safe copy of an issue for webhook payloads. */
function issueData(sim: Sim, i: Obj): Obj {
  const state = sim.get("states", i.stateId);
  return { id: i.id, identifier: i.identifier, title: i.title, description: i.description, priority: i.priority, stateId: i.stateId, state: { id: state.id, name: state.name, type: state.type }, teamId: i.teamId, assigneeId: i.assigneeId, labelIds: i.labelIds, url: `https://linear.app/${org(sim).urlKey}/issue/${i.identifier}/${slug(i.title)}`, createdAt: i.createdAt, updatedAt: i.updatedAt };
}

// ---------- resolvers ----------

function findIssue(sim: Sim, ref: string): Obj {
  const i = sim.get("issues", ref) ?? Object.values(sim.table("issues")).find((x) => x.identifier === String(ref).toUpperCase());
  if (!i || i.trashed) throw notFound("Entity");
  return i;
}

function checkIssueInput(sim: Sim, input: Obj, teamId: string) {
  if (input.priority !== undefined && !(Number.isInteger(input.priority) && input.priority >= 0 && input.priority <= 4)) throw inputError("priority must be an integer from 0 to 4");
  if (input.stateId && sim.get("states", input.stateId)?.teamId !== teamId) throw inputError("stateId: workflow state doesn't belong to the issue's team");
  if (input.assigneeId && !sim.get("users", input.assigneeId)) throw notFound("Assignee");
  for (const id of [...(input.labelIds ?? []), ...(input.addedLabelIds ?? [])]) if (!sim.get("labels", id)) throw notFound(`Label ${id}`);
  if (input.projectId && !sim.get("projects", input.projectId)) throw notFound("Project");
  if (input.parentId) findIssue(sim, input.parentId);
  if (input.estimate !== undefined && input.estimate !== null && (!Number.isInteger(input.estimate) || input.estimate < 0)) throw inputError("estimate must be a non-negative integer");
}

const payload = (sim: Sim, key: string, value: Obj | null) => ({ __typename: "Payload", success: true, lastSyncId: sim.next("sync"), [key]: value });

function lookup<T>(value: T | undefined, what: string): T {
  if (!value) throw notFound(what);
  return value;
}

const QUERY: Record<string, (sim: Sim, a: Json) => Json> = {
  viewer: (sim) => userView(sim, sim.get("users", viewerId(sim))),
  organization: (sim) => ({
    __typename: "Organization",
    ...org(sim),
    teams: (a: Json) => connection(Object.values(sim.table("teams")).map((t) => teamView(sim, t)), a),
    users: (a: Json) => connection(Object.values(sim.table("users")).map((u) => userView(sim, u)), a),
  }),
  teams: (sim, a) => connection(Object.values(sim.table("teams")).map((t) => teamView(sim, t)), a),
  team: (sim, a) => teamView(sim, lookup(sim.get("teams", a.id) ?? Object.values(sim.table("teams")).find((x) => x.key === a.id), "Team")),
  users: (sim, a) => connection(Object.values(sim.table("users")).map((u) => userView(sim, u)), a),
  user: (sim, a) => userView(sim, lookup(sim.get("users", a.id), "User")),
  issues: (sim, a) => connection(issuesFor(sim, () => true, a.includeArchived === true), a),
  issue: (sim, a) => issueView(sim, findIssue(sim, a.id)),
  searchIssues: (sim, a) => {
    const term = String(a.term ?? "").toLowerCase();
    const hits = issuesFor(sim, (i) => `${i.identifier} ${i.title} ${i.description ?? ""}`.toLowerCase().includes(term));
    return connection(hits.map((h) => ({ ...h, __typename: "IssueSearchResult" })), a);
  },
  workflowStates: (sim, a) => connection(Object.values(sim.table("states")).map(stateView), a),
  workflowState: (sim, a) => stateView(lookup(sim.get("states", a.id), "Workflow state")),
  issueLabels: (sim, a) => connection(Object.values(sim.table("labels")).map(labelView), a),
  comments: (sim, a) => connection(Object.values(sim.table("comments")).map((c) => commentView(sim, c)), a),
  projects: (sim, a) => connection(Object.values(sim.table("projects")).map((p) => projectView(sim, p)), a),
  project: (sim, a) => projectView(sim, lookup(sim.get("projects", a.id), "Project")),
};

const MUTATION: Record<string, (sim: Sim, a: Json) => Json> = {
  issueCreate: (sim, a) => {
    const input = a.input ?? {};
    const team = sim.get("teams", input.teamId);
    if (!team) throw inputError("teamId: team not found or not accessible");
    if (!String(input.title ?? "").trim()) throw inputError("title should not be empty");
    checkIssueInput(sim, input, team.id);
    const number = sim.next(`issue:${team.id}`);
    const states = statesFor(sim, team.id);
    const i = sim.put("issues", {
      id: input.id ?? uuid(sim),
      identifier: `${team.key}-${number}`,
      number,
      title: String(input.title),
      description: input.description ?? null,
      priority: input.priority ?? 0,
      estimate: input.estimate ?? null,
      teamId: team.id,
      stateId: input.stateId ?? (states.find((s) => s.type === "unstarted") ?? states[0]).id,
      assigneeId: input.assigneeId ?? null,
      creatorId: viewerId(sim),
      projectId: input.projectId ?? null,
      parentId: input.parentId ? findIssue(sim, input.parentId).id : null,
      labelIds: input.labelIds ?? [],
      dueDate: input.dueDate ?? null,
      createdAt: iso(sim),
      updatedAt: iso(sim),
      completedAt: null,
      archivedAt: null,
      trashed: false,
    });
    webhook(sim, "Issue", "create", issueData(sim, i));
    return payload(sim, "issue", issueView(sim, i));
  },
  issueUpdate: (sim, a) => {
    const i = findIssue(sim, a.id);
    const input = a.input ?? {};
    if ("title" in input && !String(input.title ?? "").trim()) throw inputError("title should not be empty");
    checkIssueInput(sim, input, i.teamId);
    const before = issueData(sim, i);
    for (const k of ["title", "description", "priority", "estimate", "stateId", "assigneeId", "projectId", "labelIds", "dueDate"]) if (k in input) i[k] = input[k];
    if (input.parentId !== undefined) i.parentId = input.parentId ? findIssue(sim, input.parentId).id : null;
    if (input.addedLabelIds) i.labelIds = [...new Set([...i.labelIds, ...input.addedLabelIds])];
    if (input.removedLabelIds) i.labelIds = i.labelIds.filter((x: string) => !input.removedLabelIds.includes(x));
    i.completedAt = sim.get("states", i.stateId).type === "completed" ? (i.completedAt ?? iso(sim)) : null;
    i.updatedAt = iso(sim);
    const after = issueData(sim, i);
    const updatedFrom = Object.fromEntries(Object.keys(before).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).map((k) => [k, before[k]]));
    webhook(sim, "Issue", "update", { ...after, updatedFrom });
    return payload(sim, "issue", issueView(sim, i));
  },
  issueAddLabel: (sim, a) => MUTATION.issueUpdate(sim, { id: a.id, input: { addedLabelIds: [a.labelId] } }),
  issueRemoveLabel: (sim, a) => MUTATION.issueUpdate(sim, { id: a.id, input: { removedLabelIds: [a.labelId] } }),
  issueArchive: (sim, a) => {
    const i = findIssue(sim, a.id);
    i.archivedAt = iso(sim);
    webhook(sim, "Issue", "update", issueData(sim, i));
    return payload(sim, "entity", issueView(sim, i));
  },
  issueDelete: (sim, a) => {
    const i = findIssue(sim, a.id);
    i.trashed = true;
    webhook(sim, "Issue", "remove", issueData(sim, i));
    return payload(sim, "entity", issueView(sim, i));
  },
  commentCreate: (sim, a) => {
    const input = a.input ?? {};
    const i = findIssue(sim, input.issueId);
    if (!String(input.body ?? "").trim()) throw inputError("body should not be empty");
    const c = sim.put("comments", { id: uuid(sim), body: String(input.body), issueId: i.id, userId: viewerId(sim), createdAt: iso(sim), updatedAt: iso(sim) });
    webhook(sim, "Comment", "create", { id: c.id, body: c.body, issueId: i.id, userId: c.userId, createdAt: c.createdAt });
    return payload(sim, "comment", commentView(sim, c));
  },
  issueLabelCreate: (sim, a) => {
    const input = a.input ?? {};
    if (!String(input.name ?? "").trim()) throw inputError("name should not be empty");
    if (Object.values(sim.table("labels")).some((l) => l.name.toLowerCase() === String(input.name).toLowerCase())) throw inputError("duplicate label name");
    const l = sim.put("labels", { id: uuid(sim), name: String(input.name), color: input.color ?? "#95a2b3", description: input.description ?? null, createdAt: iso(sim), updatedAt: iso(sim) });
    return payload(sim, "issueLabel", labelView(l));
  },
};

// ---------- execution ----------

function argValue(v: ValueNode, vars: Obj): Json {
  switch (v.kind) {
    case Kind.VARIABLE:
      return vars[v.name.value];
    case Kind.INT:
      return Number.parseInt(v.value, 10);
    case Kind.FLOAT:
      return Number.parseFloat(v.value);
    case Kind.STRING:
    case Kind.ENUM:
    case Kind.BOOLEAN:
      return v.value;
    case Kind.NULL:
      return null;
    case Kind.LIST:
      return v.values.map((x) => argValue(x, vars));
    case Kind.OBJECT:
      return Object.fromEntries(v.fields.map((f) => [f.name.value, argValue(f.value, vars)]));
  }
}

const argsOf = (f: FieldNode, vars: Obj) => Object.fromEntries((f.arguments ?? []).map((a) => [a.name.value, argValue(a.value, vars)]));

type Ctx = { vars: Obj; frags: Record<string, FragmentDefinitionNode> };

/** Wrapper types (payloads, connections) match any fragment; real types must match by name. */
function typeMatches(value: Obj, cond?: string) {
  return !cond || !value.__typename || value.__typename === cond || value.__typename === "Connection" || value.__typename === "Payload" || cond === "Node";
}

// Field names typed as lists in Linear's schema, taken from @linear/sdk 104.0.0's type declarations,
// so unmodeled list fields come back as [] (the SDK maps over them) rather than {}.
const LIST_FIELDS = new Set(
  `accent actorIds actors addedExternalUrls addedLabelIds addedLabels addedReleaseIds addedTeamIds
   addedToReleaseIds addedToReleases allowedAuthServices allowedFileUploadContentTypes and
   archivedIntegrations asanaProjectNames auditEntryTypes authenticationSessions
   availableOrganizations base candidateRepositories columnOrderBoard columnOrderList
   completedIssueCountHistory completedScopeHistory contributorWorkflowDefinitionIds countryCodes
   dependencyPackageMetadata descriptionUpdatedBy disallowedIssueFields dnsRecords documents
   domains edges entries errors externalIds externalLinks externalUrls failures flags githubLabels
   githubRepoIds grantTypes guidance headers hiddenColumns hiddenGroupsList hiddenRows history ids
   in inProgressScopeHistory includePathPatterns includePaths includePrivateTeamIds
   includeRestrictedTeamIds includeSubjects includesDependencies initiativeLabelGroupColumns
   initiatives inspectedShas issueCountHistory issuePriorityValues issueReferences issues labelIds
   labels limits links lockedOrganizations lockedUsers lostRepositoryNames memberIds milestones
   missingScopes needs newlyRequestedScopes nin nodes notificationSubscriptionTypes notifications
   oauthApplications or packages parentInitiatives path previousComments previousIdentifiers
   previousIssueTeamIds previousUrlKeys projectLabelGroupColumns projectStatuses projects
   pullRequestReferences pullRequests reactions recentReleasesByAccessKey redirectUris
   relationChanges releaseIds releaseNotes releaseSearch releases removeCollaboratorIds
   removedExternalUrls removedFromReleaseIds removedFromReleases removedLabelIds removedLabels
   removedReleaseIds removedTeamIds requestedScopes resourceTypes results revertedIssueReferences
   reviewedFiles scopeHistory scopes sharedWithUsers slaConfigurations sort sorts subInitiatives
   subscriberIds subscriptions suggestions syncedWith teamIds teams templateSearch templates
   templatesForIntegration timelineChronologyShowCycleTeamIds triageResponsibilityNotifiedUsers
   types uncompletedIssuesUponCloseIds undoIssueTeamIds unsubscribedFrom updatedNotifications
   updatedRelatedNeeds userIds userSessions users webhookResourceTypes`.split(/\s+/),
);

const looksLikeList = (name: string, set?: SelectionSetNode) => name === "nodes" || name === "edges" || (!!set && LIST_FIELDS.has(name));

/** A field the simulator doesn't model: objects come back empty and lists come back empty,
 * because the SDK's model constructors read some nested objects without a null check. */
function unmodeled(set: SelectionSetNode | undefined, ctx: Ctx): Json {
  if (!set) return null;
  const out: Obj = {};
  for (const sel of set.selections) {
    if (sel.kind === Kind.FIELD) {
      const name = sel.name.value;
      out[sel.alias?.value ?? name] = looksLikeList(name, sel.selectionSet) ? [] : name === "pageInfo" ? { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null } : unmodeled(sel.selectionSet, ctx);
    } else {
      const inner = sel.kind === Kind.INLINE_FRAGMENT ? sel.selectionSet : ctx.frags[sel.name.value]?.selectionSet;
      if (inner) Object.assign(out, unmodeled(inner, ctx));
    }
  }
  return out;
}

function project(value: Json, set: SelectionSetNode | undefined, ctx: Ctx): Json {
  if (value === undefined) return unmodeled(set, ctx);
  if (value === null) return null;
  if (!set) return typeof value === "object" && !Array.isArray(value) ? null : value;
  if (Array.isArray(value)) return value.map((v) => project(v, set, ctx));
  const out: Obj = {};
  for (const sel of set.selections) {
    if (sel.kind === Kind.FIELD) {
      const name = sel.name.value;
      const key = sel.alias?.value ?? name;
      if (name === "__typename") {
        out[key] = value.__typename ?? null;
        continue;
      }
      let v = value[name];
      if (typeof v === "function") v = v(argsOf(sel, ctx.vars));
      out[key] = v === undefined && looksLikeList(name, sel.selectionSet) ? [] : project(v, sel.selectionSet, ctx);
    } else if (sel.kind === Kind.INLINE_FRAGMENT) {
      if (typeMatches(value, sel.typeCondition?.name.value)) Object.assign(out, project(value, sel.selectionSet, ctx));
    } else {
      const frag = ctx.frags[sel.name.value];
      if (frag && typeMatches(value, frag.typeCondition.name.value)) Object.assign(out, project(value, frag.selectionSet, ctx));
    }
  }
  return out;
}

function gqlError(status: number, type: string, message: string, code: string): Res {
  return { status, body: { data: null, errors: [{ message, extensions: { type, code, userError: true, userPresentableMessage: message } }] } };
}

function execute(sim: Sim, body: Json): Res {
  if (!body || typeof body.query !== "string") return gqlError(400, "invalid input", "Must provide query string.", "GRAPHQL_VALIDATION_FAILED");
  let doc: DocumentNode;
  try {
    doc = parse(body.query);
  } catch (e) {
    return gqlError(400, "graphql error", (e as Error).message, "GRAPHQL_PARSE_FAILED");
  }
  const frags = Object.fromEntries(doc.definitions.filter((d): d is FragmentDefinitionNode => d.kind === Kind.FRAGMENT_DEFINITION).map((d) => [d.name.value, d]));
  const ops = doc.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION);
  const op = body.operationName ? ops.find((o) => o.name?.value === body.operationName) : ops[0];
  if (!op) return gqlError(400, "invalid input", "Unknown operation", "GRAPHQL_VALIDATION_FAILED");
  const defaults = Object.fromEntries((op.variableDefinitions ?? []).filter((v) => v.defaultValue).map((v) => [v.variable.name.value, argValue(v.defaultValue!, {})]));
  const vars: Obj = { ...defaults, ...(body.variables ?? {}) };
  const isMutation = op.operation === "mutation";
  const roots = isMutation ? MUTATION : QUERY;
  const data: Obj = {};
  try {
    for (const sel of op.selectionSet.selections) {
      if (sel.kind !== Kind.FIELD) continue;
      const name = sel.name.value;
      const key = sel.alias?.value ?? name;
      if (name === "__typename") {
        data[key] = isMutation ? "Mutation" : "Query";
        continue;
      }
      const fn = roots[name];
      if (!fn) throw new GqlError("graphql error", `Cannot query field "${name}" on type "${isMutation ? "Mutation" : "Query"}".`);
      data[key] = project(fn(sim, argsOf(sel, vars)), sel.selectionSet, { vars, frags });
    }
  } catch (e) {
    if (!(e instanceof GqlError)) throw e;
    return gqlError(e.status, e.type, e.message, e.type === "invalid input" ? "INPUT_ERROR" : "GRAPHQL_VALIDATION_FAILED");
  }
  return { status: 200, body: { data } };
}

// ---------- scenarios ----------

function base(sim: Sim, name: string, urlKey: string) {
  const viewer = sim.put("users", { id: uuid(sim), name: "Understudy Agent", email: "agent@harbor.example", active: true, admin: false, guest: false, createdAt: iso(sim) });
  sim.put("organization", { id: uuid(sim), name, urlKey, viewerId: viewer.id, createdAt: iso(sim) });
}

function makeTeam(sim: Sim, name: string, key: string) {
  const t = sim.put("teams", { id: uuid(sim), name, key, description: null, private: false, createdAt: iso(sim) });
  const states: [string, string, string][] = [
    ["Backlog", "backlog", "#bec2c8"],
    ["Todo", "unstarted", "#e2e2e2"],
    ["In Progress", "started", "#f2c94c"],
    ["In Review", "started", "#5e6ad2"],
    ["Done", "completed", "#5e6ad2"],
    ["Canceled", "canceled", "#95a2b3"],
  ];
  states.forEach(([n, type, color], position) => sim.put("states", { id: uuid(sim), name: n, type, color, position, teamId: t.id, createdAt: iso(sim) }));
  return t;
}

export const linear: Vendor = {
  name: "linear",
  title: "Linear",
  defaultPort: 4018,
  connect: (url) => `new LinearClient({ apiKey: "lin_api_understudy", apiUrl: "${url}/graphql" })`,
  parseBody(raw) {
    return raw ? JSON.parse(raw) : {};
  },
  handle(req: Req, sim: Sim) {
    if (req.path !== "/graphql") return gqlError(404, "invalid input", "Not found", "NOT_FOUND");
    const auth = String(req.headers.authorization ?? "");
    if (!auth) return gqlError(401, "authentication error", "Authentication required, not authenticated", "AUTHENTICATION_ERROR");
    if (!/^(lin_api_\w+|Bearer\s+\S+)$/.test(auth)) return gqlError(401, "authentication error", "Authentication failed - invalid API key", "AUTHENTICATION_ERROR");
    if (req.method !== "POST") return gqlError(405, "invalid input", "Use POST", "METHOD_NOT_ALLOWED");
    return execute(sim, req.body);
  },
  pageParam: { name: "first", default: 50 },
  rateLimit: { requests: 1500, perMs: 3_600_000, status: 429, note: "Linear's API key limit, 1,500 requests per hour" },
  rejected(status) {
    if (status === 401) return gqlError(401, "authentication error", "Authentication failed - API key revoked", "AUTHENTICATION_ERROR");
    if (status === 429) return gqlError(429, "ratelimited", "Rate limit exceeded", "RATELIMITED");
    return gqlError(status, "internal error", "Internal server error", "INTERNAL_SERVER_ERROR");
  },
  scenarios: {
    empty: {
      description: "An organization with the agent as its only member and one team (ENG) with the default workflow.",
      load(sim) {
        base(sim, "Understudy", "understudy");
        makeTeam(sim, "Engineering", "ENG");
      },
    },
    roadmap: {
      description: "Harbor Labs: the ENG team with 5 issues across the workflow (priorities, estimates, labels, a sub-issue, a comment), a project, and 3 people.",
      load(sim) {
        base(sim, "Harbor Labs", "harbor");
        const ada = sim.put("users", { id: uuid(sim), name: "Ada Park", email: "ada@harbor.example", active: true, admin: true, guest: false, createdAt: iso(sim) });
        const ben = sim.put("users", { id: uuid(sim), name: "Ben Ortiz", email: "ben@harbor.example", active: true, admin: false, guest: false, createdAt: iso(sim) });
        const eng = makeTeam(sim, "Engineering", "ENG");
        const label = (name: string, color: string) => sim.put("labels", { id: uuid(sim), name, color, description: null, createdAt: iso(sim), updatedAt: iso(sim) });
        const bug = label("Bug", "#eb5757");
        const feature = label("Feature", "#bb87fc");
        const infra = label("Infra", "#4ea7fc");
        const proj = sim.put("projects", { id: uuid(sim), name: "Export v2", description: "Faster, streaming CSV export", state: "started", leadId: ada.id, targetDate: "2026-02-15", createdAt: iso(sim), updatedAt: iso(sim) });
        const st = (n: string) => statesFor(sim, eng.id).find((s) => s.name === n)!.id;
        const make = (input: Obj) => {
          sim.clock += 3_600_000;
          return MUTATION.issueCreate(sim, { input: { teamId: eng.id, ...input } }).issue;
        };
        const parent = make({ title: "CSV export times out over 50 MB", description: "Customers hit the 30s gateway timeout.", priority: 1, estimate: 5, stateId: st("In Progress"), assigneeId: ben.id, labelIds: [bug.id], projectId: proj.id });
        make({ title: "Stream export rows instead of buffering", priority: 2, estimate: 3, stateId: st("Todo"), assigneeId: ben.id, labelIds: [infra.id], projectId: proj.id, parentId: parent.id });
        make({ title: "SSO redirect drops the state param", priority: 2, estimate: 2, stateId: st("Done"), assigneeId: ada.id, labelIds: [bug.id] });
        make({ title: "Dark mode for charts", priority: 4, estimate: 1, stateId: st("Backlog"), labelIds: [feature.id] });
        make({ title: "Webhook retries can double-charge", priority: 1, estimate: 3, stateId: st("Todo"), labelIds: [bug.id] });
        MUTATION.commentCreate(sim, { input: { issueId: parent.id, body: "Reproduced with a 60 MB file; streaming fixes it." } });
      },
    },
  },
};
