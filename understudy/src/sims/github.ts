// A local, stateful stand-in for the GitHub REST API (issues, pull requests, reviews, labels,
// branches, files, commits, diffs, search, webhooks), written from GitHub's public REST docs.
// Point Octokit at it with new Octokit({ auth: "ghp_x", baseUrl: "<base>" }).
//
// Tokens: any token acts as the scenario's agent account. A token ending in _as_<login> acts as
// that user, so tests can play the maintainers.
import { createHash, randomUUID } from "node:crypto";
import { dispatch, hmacHex, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";
import { applyMerge, blobSha, isBinary, patchOf } from "./github-git.ts";

type C = { req: Req; sim: Sim; b: Json; q: URLSearchParams; me: Json | null; base: string };

/** Signing secret for `--forward github=URL` deliveries. */
export const GITHUB_WEBHOOK_SECRET = "understudy_github_webhook_secret";

const DOCS = "https://docs.github.com/rest";
const ok = (body: Json, status = 200, headers?: Record<string, string>): Res => ({ status, body, headers });
const fail = (status: number, message: string): Res => ({ status, body: { message, documentation_url: DOCS, status: String(status) } });
const notFound = () => fail(404, "Not Found");
const unprocessable = (message: string) => fail(422, message);
const invalid = (resource: string, field: string, code = "invalid"): Res => ({ status: 422, body: { message: "Validation Failed", errors: [{ resource, field, code }], documentation_url: DOCS, status: "422" } });

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const sha = (sim: Sim) => createHash("sha1").update(`${sim.seed}:${sim.next("sha")}`).digest("hex");
const issueKey = (repo: string, n: Json) => `${repo}#${n}`;

// ---------- records ----------

const API = "https://api.github.com";

// Hypermedia URLs point at the simulator when the caller knows its base, so links an agent follows stay local.
function userOut(u: Json, base = API) {
  const at = `${base}/users/${u.login}`;
  return {
    login: u.login,
    id: u.num,
    node_id: u.node_id,
    avatar_url: `https://avatars.githubusercontent.com/u/${u.num}?v=4`,
    gravatar_id: "",
    url: at,
    html_url: `https://github.com/${u.login}`,
    followers_url: `${at}/followers`,
    following_url: `${at}/following{/other_user}`,
    gists_url: `${at}/gists{/gist_id}`,
    starred_url: `${at}/starred{/owner}{/repo}`,
    subscriptions_url: `${at}/subscriptions`,
    organizations_url: `${at}/orgs`,
    repos_url: `${at}/repos`,
    events_url: `${at}/events{/privacy}`,
    received_events_url: `${at}/received_events`,
    type: u.type,
    user_view_type: "public",
    site_admin: false,
  };
}

const REPO_LINKS: Record<string, string> = {
  forks: "/forks", keys: "/keys{/key_id}", collaborators: "/collaborators{/collaborator}", teams: "/teams", hooks: "/hooks", issue_events: "/issues/events{/number}", events: "/events", assignees: "/assignees{/user}", branches: "/branches{/branch}", tags: "/tags", blobs: "/git/blobs{/sha}", git_tags: "/git/tags{/sha}", git_refs: "/git/refs{/sha}", trees: "/git/trees{/sha}", statuses: "/statuses/{sha}", languages: "/languages", stargazers: "/stargazers", contributors: "/contributors", subscribers: "/subscribers", subscription: "/subscription", commits: "/commits{/sha}", git_commits: "/git/commits{/sha}", comments: "/comments{/number}", issue_comment: "/issues/comments{/number}", contents: "/contents/{+path}", compare: "/compare/{base}...{head}", merges: "/merges", archive: "/{archive_format}{/ref}", downloads: "/downloads", issues: "/issues{/number}", pulls: "/pulls{/number}", milestones: "/milestones{/number}", notifications: "/notifications{?since,all,participating}", labels: "/labels{/name}", releases: "/releases{/id}", deployments: "/deployments",
};

function repoOut(sim: Sim, r: Json, me: Json | null, base = API) {
  const open = Object.values(sim.table("issues")).filter((i) => i.repo === r.id && i.state === "open").length;
  const admin = !!me && (me.login === r.owner || r.maintainers.includes(me.login));
  const at = `${base}/repos/${r.id}`;
  return {
    id: r.num,
    node_id: r.node_id,
    name: r.name,
    full_name: r.id,
    private: r.private,
    owner: userOut(sim.get("users", r.owner), base),
    html_url: `https://github.com/${r.id}`,
    description: r.description,
    fork: false,
    url: at,
    ...Object.fromEntries(Object.entries(REPO_LINKS).map(([k, v]) => [`${k}_url`, `${at}${v}`])),
    git_url: `git://github.com/${r.id}.git`,
    ssh_url: `git@github.com:${r.id}.git`,
    clone_url: `https://github.com/${r.id}.git`,
    svn_url: `https://github.com/${r.id}`,
    mirror_url: null,
    homepage: null,
    language: null,
    size: 0,
    forks: 0,
    forks_count: 0,
    stargazers_count: 0,
    watchers: 0,
    watchers_count: 0,
    network_count: 0,
    subscribers_count: 1 + r.maintainers.length,
    default_branch: r.default_branch,
    open_issues_count: open,
    open_issues: open,
    visibility: r.private ? "private" : "public",
    archived: false,
    disabled: false,
    has_issues: true,
    has_projects: true,
    has_wiki: true,
    has_pages: false,
    has_downloads: true,
    has_discussions: false,
    has_pull_requests: true,
    pull_request_creation_policy: "all",
    temp_clone_token: null,
    is_template: false,
    allow_forking: true,
    web_commit_signoff_required: false,
    license: null,
    topics: [],
    created_at: r.created_at,
    updated_at: r.updated_at,
    pushed_at: r.updated_at,
    permissions: { admin, maintain: admin, push: canWrite(r, me), triage: canWrite(r, me), pull: true },
  };
}

/** A repository nested in another object (a pull request side) is the shorter repository form. */
function nestedRepo(r: Json) {
  const { network_count: _n, subscribers_count: _s, permissions: _p, temp_clone_token: _t, ...rest } = r;
  return rest;
}

/** GET /pulls lists the "simple" pull request; the merge and diff stats come only from GET /pulls/{n}. */
function simplePull(p: Json) {
  const { comments: _c, repository_url: _r, labels_url: _l, events_url: _e, merged: _m, merged_by: _mb, mergeable: _mg, mergeable_state: _ms, commits: _co, additions: _a, deletions: _d, changed_files: _f, ...rest } = p;
  return rest;
}

function labelOut(l: Json, base = API) {
  const repo = l.repo ?? String(l.id ?? "").split(":")[0];
  return { id: l.num, node_id: l.node_id, url: `${base}/repos/${repo}/labels/${encodeURIComponent(l.name)}`, name: l.name, color: l.color, description: l.description, default: false, archived_at: null, archived_by: null };
}

function issueOut(c: Ctx, i: Json) {
  const out: Json = {
    id: i.num,
    node_id: i.node_id,
    number: i.number,
    title: i.title,
    body: i.body,
    state: i.state,
    state_reason: i.state_reason,
    locked: false,
    user: userOut(c.sim.get("users", i.user), c.base),
    labels: i.labels.map((n: string) => labelOut(c.sim.get("labels", `${i.repo}:${n}`), c.base)),
    assignee: i.assignees[0] ? userOut(c.sim.get("users", i.assignees[0]), c.base) : null,
    assignees: i.assignees.map((a: string) => userOut(c.sim.get("users", a), c.base)),
    milestone: null,
    type: null,
    issue_field_values: [],
    closed_by: i.closed_by ? userOut(c.sim.get("users", i.closed_by), c.base) : null,
    active_lock_reason: null,
    performed_via_github_app: null,
    reactions: { url: `${c.base}/repos/${i.repo}/issues/${i.number}/reactions`, total_count: 0, "+1": 0, "-1": 0, laugh: 0, hooray: 0, confused: 0, heart: 0, rocket: 0, eyes: 0 },
    comments: Object.values(c.sim.table("comments")).filter((x) => x.issue === i.id).length,
    created_at: i.created_at,
    updated_at: i.updated_at,
    closed_at: i.closed_at,
    author_association: i.user === c.sim.get("repos", i.repo).owner ? "OWNER" : "CONTRIBUTOR",
    html_url: `https://github.com/${i.repo}/${i.is_pr ? "pull" : "issues"}/${i.number}`,
    url: `${c.base}/repos/${i.repo}/issues/${i.number}`,
    comments_url: `${c.base}/repos/${i.repo}/issues/${i.number}/comments`,
    repository_url: `${c.base}/repos/${i.repo}`,
    labels_url: `${c.base}/repos/${i.repo}/issues/${i.number}/labels{/name}`,
    events_url: `${c.base}/repos/${i.repo}/issues/${i.number}/events`,
    timeline_url: `${c.base}/repos/${i.repo}/issues/${i.number}/timeline`,
  };
  if (i.is_pr) out.draft = i.draft;
  if (i.is_pr) out.pull_request = { url: `${c.base}/repos/${i.repo}/pulls/${i.number}`, html_url: out.html_url, diff_url: `${out.html_url}.diff`, patch_url: `${out.html_url}.patch`, merged_at: i.merged_at ?? null };
  return out;
}

function pullOut(c: Ctx, i: Json) {
  // A pull request carries most issue fields, but not these.
  const { pull_request: _pr, state_reason: _sr, performed_via_github_app: _app, closed_by: _cb, type: _t, issue_field_values: _ifv, timeline_url: _tl, reactions: _re, ...base } = issueOut(c, i);
  const repo = c.sim.get("repos", i.repo);
  const { head, base: baseSha } = pullShas(c.sim, i);
  const files = pullFiles(c, i);
  const mergeable = i.mergeable && !!mergeTrees(c.sim, i.repo, baseSha, head);
  const sum = (k: string) => files.reduce((n, f) => n + f[k], 0);
  const side = (ref: string, s: string | undefined) => ({ label: `${repo.owner}:${ref}`, ref, sha: s, repo: nestedRepo(repoOut(c.sim, repo, c.me, c.base)), user: userOut(c.sim.get("users", repo.owner), c.base) });
  const at = `${c.base}/repos/${i.repo}/pulls/${i.number}`;
  const issue = `${c.base}/repos/${i.repo}/issues/${i.number}`;
  return {
    ...base,
    html_url: `https://github.com/${i.repo}/pull/${i.number}`,
    url: at,
    diff_url: `https://github.com/${i.repo}/pull/${i.number}.diff`,
    patch_url: `https://github.com/${i.repo}/pull/${i.number}.patch`,
    issue_url: issue,
    commits_url: `${at}/commits`,
    review_comments_url: `${at}/comments`,
    review_comment_url: `${c.base}/repos/${i.repo}/pulls/comments{/number}`,
    comments_url: `${issue}/comments`,
    statuses_url: `${c.base}/repos/${i.repo}/statuses/${head}`,
    _links: { self: { href: at }, html: { href: `https://github.com/${i.repo}/pull/${i.number}` }, issue: { href: issue }, comments: { href: `${issue}/comments` }, review_comments: { href: `${at}/comments` }, review_comment: { href: `${c.base}/repos/${i.repo}/pulls/comments{/number}` }, commits: { href: `${at}/commits` }, statuses: { href: `${c.base}/repos/${i.repo}/statuses/${head}` } },
    auto_merge: null,
    requested_teams: [],
    head: side(i.head, head),
    base: side(i.base, baseSha),
    draft: i.draft,
    merged: !!i.merged_at,
    merged_at: i.merged_at ?? null,
    merge_commit_sha: i.merge_sha ?? null,
    merged_by: i.merged_by ? userOut(c.sim.get("users", i.merged_by), c.base) : null,
    mergeable: i.state === "open" ? mergeable : null,
    mergeable_state: i.state !== "open" ? "unknown" : !mergeable ? "dirty" : i.draft ? "draft" : "clean",
    requested_reviewers: [],
    commits: commitsBetween(c.sim, i.repo, baseSha, head).length,
    additions: sum("additions"),
    deletions: sum("deletions"),
    changed_files: files.length,
  };
}

function commentOut(c: Ctx, x: Json) {
  return {
    id: x.num,
    node_id: x.node_id,
    body: x.body,
    user: userOut(c.sim.get("users", x.user), c.base),
    created_at: x.created_at,
    updated_at: x.updated_at,
    author_association: "CONTRIBUTOR",
    performed_via_github_app: null,
    minimized: null,
    reactions: { url: `${c.base}/repos/${x.repo}/issues/comments/${x.num}/reactions`, total_count: 0, "+1": 0, "-1": 0, laugh: 0, hooray: 0, confused: 0, heart: 0, rocket: 0, eyes: 0 },
    html_url: `https://github.com/${x.repo}/issues/${x.number}#issuecomment-${x.num}`,
    issue_url: `${c.base}/repos/${x.repo}/issues/${x.number}`,
    url: `${c.base}/repos/${x.repo}/issues/comments/${x.num}`,
  };
}

function reviewOut(c: Ctx, x: Json) {
  return { id: x.num, node_id: `PRR_${x.num}`, user: userOut(c.sim.get("users", x.user), c.base), body: x.body, state: x.state, submitted_at: x.submitted_at, commit_id: x.commit_id, author_association: "CONTRIBUTOR" };
}

function hookOut(h: Json) {
  const { secret, ...config } = h.config;
  return { type: "Repository", id: h.num, name: "web", active: h.active, events: h.events, config: secret ? { ...config, secret: "********" } : config, created_at: h.created_at, updated_at: h.created_at };
}

// ---------- files and commits ----------

// A commit keeps its whole tree as { path: blob sha }. Repositories here are small, so no tree objects.
type Files = Record<string, string>;

const commitOf = (sim: Sim, repo: string, id: string): Json => sim.get("commits", `${repo}:${id}`);
const bytesOf = (sim: Sim, blob?: string) => Buffer.from(blob ? sim.get("blobs", blob).content : "", "base64");
const treeSha = (files: Files) => createHash("sha1").update(JSON.stringify(Object.entries(files))).digest("hex");
const sorted = (files: Files): Files => Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));

function putBlob(sim: Sim, bytes: Buffer) {
  const id = blobSha(bytes);
  if (!sim.get("blobs", id)) sim.put("blobs", { id, content: bytes.toString("base64"), size: bytes.length });
  return id;
}

type Who = { name: string; email: string; date?: string; login?: string };

function addCommit(sim: Sim, repo: string, files: Files, message: string, parents: string[], author: Who, committer = author) {
  const id = sha(sim);
  const stamp = (w: Who) => ({ name: w.name, email: w.email, date: w.date ?? iso(sim.now()), login: w.login ?? null });
  return sim.put("commits", { id: `${repo}:${id}`, repo, sha: id, node_id: `C_${id.slice(0, 16)}`, message, parents, author: stamp(author), committer: stamp(committer), files: sorted(files) });
}

/** A branch, "heads/x", "refs/heads/x" or a full or shortened commit id. */
function resolve(sim: Sim, r: Json, ref?: string | null): Json | undefined {
  const name = String(ref || r.default_branch).replace(/^(refs\/)?heads\//, "");
  const branch = sim.get("branches", `${r.id}:${name}`);
  if (branch) return commitOf(sim, r.id, branch.sha);
  if (!/^[0-9a-f]{7,40}$/.test(name)) return undefined;
  return commitOf(sim, r.id, name) ?? Object.values(sim.table("commits")).find((x) => x.repo === r.id && x.sha.startsWith(name));
}

/** Every commit reachable from `from`, nearest first. */
function history(sim: Sim, repo: string, from: string): Json[] {
  const seen = new Set<string>();
  const queue = [from];
  const out: Json[] = [];
  for (let id = queue.shift(); id; id = queue.shift()) {
    const x = seen.has(id) ? undefined : commitOf(sim, repo, id);
    if (!x) continue;
    seen.add(id);
    out.push(x);
    queue.push(...x.parents);
  }
  return out;
}

/** Commits on `head` that `base` doesn't have, oldest first. */
function commitsBetween(sim: Sim, repo: string, base: string, head: string) {
  const have = new Set(history(sim, repo, base).map((x) => x.sha));
  return history(sim, repo, head).filter((x) => !have.has(x.sha)).reverse();
}

function mergeBase(sim: Sim, repo: string, a: string, b: string): Json | undefined {
  const mine = new Set(history(sim, repo, a).map((x) => x.sha));
  return history(sim, repo, b).find((x) => mine.has(x.sha));
}

/** `theirs` merged into `ours`, or undefined on a conflict. */
function mergeFiles(sim: Sim, base: Files, ours: Files, theirs: Files): Files | undefined {
  const out = { ...ours };
  for (const path of new Set([...Object.keys(base), ...Object.keys(theirs)])) {
    const [b, o, t] = [base[path], ours[path], theirs[path]];
    if (t === b || t === o) continue;
    if (o === b) {
      if (t) out[path] = t;
      else delete out[path];
      continue;
    }
    const [x, y, z] = [b, o, t].map((id) => bytesOf(sim, id));
    const merged = b && o && t && ![x, y, z].some(isBinary) ? applyMerge(x.toString(), y.toString(), z.toString()) : undefined;
    if (merged === undefined) return undefined;
    out[path] = putBlob(sim, Buffer.from(merged));
  }
  return out;
}

function mergeTrees(sim: Sim, repo: string, base: string, head: string): Files | undefined {
  const files = (id?: string): Files => (id && commitOf(sim, repo, id)?.files) || {};
  return mergeFiles(sim, files(mergeBase(sim, repo, base, head)?.sha), files(base), files(head));
}

/** The two ends of a pull request. A merged or orphaned one remembers them. */
function pullShas(sim: Sim, i: Json): { base: string; head: string } {
  const at = (name: string) => sim.get("branches", `${i.repo}:${name}`)?.sha ?? "";
  return { base: i.base_sha ?? at(i.base), head: i.head_sha ?? at(i.head) };
}

function diffOut(c: Ctx, repo: string, before: Files, after: Files, ref: string): Json[] {
  return Object.keys(sorted({ ...before, ...after }))
    .filter((path) => before[path] !== after[path])
    .map((path) => {
      const [a, b] = [bytesOf(c.sim, before[path]), bytesOf(c.sim, after[path])];
      const d = isBinary(a) || isBinary(b) ? { additions: 0, deletions: 0 } : patchOf(a.toString(), b.toString());
      return {
        sha: after[path] ?? before[path],
        filename: path,
        status: !before[path] ? "added" : !after[path] ? "removed" : "modified",
        additions: d.additions,
        deletions: d.deletions,
        changes: d.additions + d.deletions,
        blob_url: `https://github.com/${repo}/blob/${ref}/${path}`,
        raw_url: `https://github.com/${repo}/raw/${ref}/${path}`,
        contents_url: `${c.base}/repos/${repo}/contents/${encodeURIComponent(path)}?ref=${ref}`,
        ...("patch" in d ? { patch: d.patch } : {}),
      };
    });
}

function pullFiles(c: Ctx, i: Json): Json[] {
  const { base, head } = pullShas(c.sim, i);
  return diffOut(c, i.repo, mergeBase(c.sim, i.repo, base, head)?.files ?? {}, commitOf(c.sim, i.repo, head)?.files ?? {}, head);
}

const UNSIGNED = { verified: false, reason: "unsigned", signature: null, payload: null, verified_at: null };
const signature = ({ login: _login, ...who }: Json) => who;

function commitOut(c: Ctx, x: Json) {
  const at = `${c.base}/repos/${x.repo}`;
  const person = (login: string | null) => (login && c.sim.get("users", login) ? userOut(c.sim.get("users", login), c.base) : null);
  const tree = treeSha(x.files);
  return {
    sha: x.sha,
    node_id: x.node_id,
    commit: { author: signature(x.author), committer: signature(x.committer), message: x.message, tree: { sha: tree, url: `${at}/git/trees/${tree}` }, url: `${at}/git/commits/${x.sha}`, comment_count: 0, verification: UNSIGNED },
    url: `${at}/commits/${x.sha}`,
    html_url: `https://github.com/${x.repo}/commit/${x.sha}`,
    comments_url: `${at}/commits/${x.sha}/comments`,
    author: person(x.author.login),
    committer: person(x.committer.login),
    parents: x.parents.map((p: string) => ({ sha: p, url: `${at}/commits/${p}`, html_url: `https://github.com/${x.repo}/commit/${p}` })),
  };
}

const parentFiles = (sim: Sim, x: Json): Files => (x.parents[0] && commitOf(sim, x.repo, x.parents[0])?.files) || {};

/** One file or folder, as GET /contents lists it. */
function entryOut(c: Ctx, repo: string, path: string, ref: string, blob?: string) {
  const url = `${c.base}/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${ref}`;
  const git = blob ? `${c.base}/repos/${repo}/git/blobs/${blob}` : `${c.base}/repos/${repo}/git/trees/${ref}`;
  const html = `https://github.com/${repo}/${blob ? "blob" : "tree"}/${ref}/${path}`;
  return {
    name: path.split("/").at(-1),
    path,
    sha: blob ?? createHash("sha1").update(`${ref}:${path}`).digest("hex"),
    size: blob ? c.sim.get("blobs", blob).size : 0,
    url,
    html_url: html,
    git_url: git,
    download_url: blob ? `https://raw.githubusercontent.com/${repo}/${ref}/${path}` : null,
    type: blob ? "file" : "dir",
    _links: { self: url, git, html },
  };
}

/** The names directly inside a folder ("" is the root): each file with its blob, each folder without one. */
function folder(files: Files, dir: string): [string, string | undefined][] {
  const prefix = dir ? `${dir}/` : "";
  const out = new Map<string, string | undefined>();
  for (const [path, blob] of Object.entries(files)) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    const cut = rest.indexOf("/");
    if (cut < 0) out.set(path, blob);
    else out.set(prefix + rest.slice(0, cut), undefined);
  }
  return [...out].sort(([a], [b]) => (a < b ? -1 : 1));
}

function fileOut(c: C, r: Json, path: string, ref: string, blob: string): Res {
  if (String(c.req.headers.accept ?? "").includes("raw")) return { status: 200, body: bytesOf(c.sim, blob), headers: { "content-type": "application/vnd.github.raw+json; charset=utf-8" } };
  const content = c.sim.get("blobs", blob).content.replace(/.{1,60}/g, "$&\n");
  return ok({ ...entryOut(c, r.id, path, ref, blob), content, encoding: "base64" });
}

function push(c: Ctx, r: Json, branch: Json, to: string) {
  const before = branch.sha;
  const commits = commitsBetween(c.sim, r.id, before, to);
  branch.sha = to;
  r.updated_at = iso(c.sim.now());
  const line = (x: Json) => {
    const files = diffOut(c, r.id, parentFiles(c.sim, x), x.files, x.sha);
    const named = (s: string) => files.filter((f) => f.status === s).map((f) => f.filename);
    const who = ({ name, email, login }: Json) => ({ name, email, ...(login ? { username: login } : {}) });
    return { id: x.sha, tree_id: treeSha(x.files), distinct: true, message: x.message, timestamp: x.committer.date, url: `https://github.com/${r.id}/commit/${x.sha}`, author: who(x.author), committer: who(x.committer), added: named("added"), removed: named("removed"), modified: named("modified") };
  };
  event(c, r, "push", {
    ref: `refs/heads/${branch.name}`,
    before,
    after: to,
    created: false,
    deleted: false,
    forced: !history(c.sim, r.id, to).some((x) => x.sha === before),
    base_ref: null,
    compare: `https://github.com/${r.id}/compare/${before.slice(0, 12)}...${to.slice(0, 12)}`,
    commits: commits.map(line),
    head_commit: line(commitOf(c.sim, r.id, to)),
    pusher: { name: c.me?.login, email: c.me?.email },
  });
}

const self = (c: Ctx): Who => ({ name: c.me!.name, email: c.me!.email, login: c.me!.login });

type Write = { r: Json; branch: Json; tip: Json; current?: string; author: Who; committer: Who };

/** The checks PUT and DELETE /contents share; returns the branch and its tip. */
function fileWrite(c: C, p: Json): Res | Write {
  const r = repoOf(c, p);
  if (!r) return notFound();
  const bad = needWrite(c, r);
  if (bad) return bad;
  if (!c.b.message) return lacks("message");
  if (p.path.split("/").some((x: string) => !x || x === "." || x === ".." || x === ".git")) return unprocessable("path contains a malformed path component");
  for (const who of ["author", "committer"]) for (const k of ["name", "email"]) if (c.b[who] && !c.b[who][k]) return lacks(k);
  const name = c.b.branch ?? r.default_branch;
  const branch = c.sim.get("branches", `${r.id}:${name}`);
  if (!branch) return fail(404, `Branch ${name} not found`);
  const tip = commitOf(c.sim, r.id, branch.sha);
  const committer = c.b.committer ?? self(c);
  const current = tip.files[p.path];
  if (current && !c.b.sha) return lacks("sha");
  if (current && c.b.sha !== current) return fail(409, `${p.path} does not match ${c.b.sha}`);
  return { r, branch, tip, current, committer, author: c.b.author ?? committer };
}

const lacks = (field: string) => unprocessable(`Invalid request.\n\n"${field}" wasn't supplied.`);

function writeOut(c: C, x: Json, content: Json, status: number): Res {
  const { commit, sha: id, node_id, html_url, parents } = commitOut(c, x);
  const { comment_count: _c, ...rest } = commit;
  return ok({ content, commit: { sha: id, node_id, html_url, ...rest, parents } }, status);
}

function readContents(c: C, p: Json): Res {
  const r = repoOf(c, p);
  if (!r) return notFound();
  const asked = c.q.get("ref");
  const tip = resolve(c.sim, r, asked);
  if (!tip) return fail(404, `No commit found for the ref ${asked}`);
  const ref = asked || r.default_branch;
  const path = p.path ?? "";
  if (tip.files[path]) return fileOut(c, r, path, ref, tip.files[path]);
  const inside = folder(tip.files, path);
  if (!inside.length && path) return notFound();
  const entries = inside.map(([name, blob]) => entryOut(c, r.id, name, ref, blob));
  return ok(String(c.req.headers.accept ?? "").includes("object") ? { ...entryOut(c, r.id, path, ref), entries } : entries);
}

function refIn(c: C, p: Json) {
  const r = repoOf(c, p);
  const m = /^heads\/(.+)$/.exec(p.ref);
  return { r, branch: r && m ? c.sim.get("branches", `${r.id}:${m[1]}`) : undefined };
}

const refOut = (c: Ctx, r: Json, b: Json) => ({ ref: `refs/heads/${b.name}`, node_id: b.node_id, url: `${c.base}/repos/${r.id}/git/refs/heads/${b.name}`, object: { sha: b.sha, type: "commit", url: `${c.base}/repos/${r.id}/git/commits/${b.sha}` } });

const gitRoutes: Route<C>[] = [
  [
    "GET",
    "/repos/:owner/:repo/readme",
    (c, p) => {
      const r = repoOf(c, p);
      const tip = r && resolve(c.sim, r, c.q.get("ref"));
      const path = tip && Object.keys(tip.files).find((f) => /^readme(\.\w+)?$/i.test(f));
      return path ? fileOut(c, r, path, c.q.get("ref") ?? r.default_branch, tip.files[path]) : notFound();
    },
  ],
  ["GET", "/repos/:owner/:repo/contents", readContents],
  ["GET", "/repos/:owner/:repo/contents/:path*", readContents],
  [
    "PUT",
    "/repos/:owner/:repo/contents/:path*",
    (c, p) => {
      const w = fileWrite(c, p);
      if (isRes(w)) return w;
      if (typeof c.b.content !== "string") return lacks("content");
      const raw = c.b.content.replace(/\s/g, "");
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw) || raw.length % 4 !== 0) return unprocessable("content is not valid Base64");
      if (Object.keys(w.tip.files).some((f) => f.startsWith(`${p.path}/`) || p.path.startsWith(`${f}/`))) return unprocessable("path is a folder, or a file stands where it needs one");
      const blob = putBlob(c.sim, Buffer.from(raw, "base64"));
      const x = addCommit(c.sim, w.r.id, { ...w.tip.files, [p.path]: blob }, String(c.b.message), [w.tip.sha], w.author, w.committer);
      push(c, w.r, w.branch, x.sha);
      return writeOut(c, x, entryOut(c, w.r.id, p.path, w.branch.name, blob), w.current ? 200 : 201);
    },
  ],
  [
    "DELETE",
    "/repos/:owner/:repo/contents/:path*",
    (c, p) => {
      // Octokit sends a DELETE's parameters in the body; other clients may use the query string.
      c.b = { ...Object.fromEntries(c.q), ...c.b };
      const w = fileWrite(c, p);
      if (isRes(w)) return w;
      if (!w.current) return notFound();
      const { [p.path]: _gone, ...files } = w.tip.files;
      const x = addCommit(c.sim, w.r.id, files, String(c.b.message), [w.tip.sha], w.author, w.committer);
      push(c, w.r, w.branch, x.sha);
      return writeOut(c, x, null, 200);
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/commits",
    (c, p) => {
      const r = repoOf(c, p);
      const tip = r && resolve(c.sim, r, c.q.get("sha"));
      if (!tip) return notFound();
      const [path, author, since, until] = ["path", "author", "since", "until"].map((k) => c.q.get(k));
      const touches = (x: Json) => diffOut(c, r.id, parentFiles(c.sim, x), x.files, x.sha).some((f) => f.filename === path || f.filename.startsWith(`${path}/`));
      const rows = history(c.sim, r.id, tip.sha).filter(
        (x) => (!author || x.author.login === author || x.author.email === author) && (!since || x.committer.date >= since) && (!until || x.committer.date <= until) && (!path || touches(x)),
      );
      rows.sort((a, b) => (a.committer.date < b.committer.date ? 1 : a.committer.date > b.committer.date ? -1 : 0));
      return paginate(c, rows.map((x) => commitOut(c, x)));
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/commits/:ref*",
    (c, p) => {
      const r = repoOf(c, p);
      if (!r) return notFound();
      const x = resolve(c.sim, r, p.ref);
      if (!x) return unprocessable(`No commit found for SHA: ${p.ref}`);
      const files = diffOut(c, r.id, parentFiles(c.sim, x), x.files, x.sha);
      const n = (k: string) => files.reduce((t, f) => t + f[k], 0);
      return ok({ ...commitOut(c, x), stats: { total: n("changes"), additions: n("additions"), deletions: n("deletions") }, files });
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/compare/:range*",
    (c, p) => {
      const r = repoOf(c, p);
      const [a, b] = p.range.split("...");
      const base = r && a && resolve(c.sim, r, a);
      const head = r && b && resolve(c.sim, r, b);
      if (!base || !head) return notFound();
      const ahead = commitsBetween(c.sim, r.id, base.sha, head.sha);
      const behind = commitsBetween(c.sim, r.id, head.sha, base.sha).length;
      const common = mergeBase(c.sim, r.id, base.sha, head.sha);
      const html = `https://github.com/${r.id}/compare/${a}...${b}`;
      return ok({
        url: `${c.base}/repos/${r.id}/compare/${a}...${b}`,
        html_url: html,
        permalink_url: html,
        diff_url: `${html}.diff`,
        patch_url: `${html}.patch`,
        base_commit: commitOut(c, base),
        merge_base_commit: commitOut(c, common ?? base),
        status: ahead.length && behind ? "diverged" : ahead.length ? "ahead" : behind ? "behind" : "identical",
        ahead_by: ahead.length,
        behind_by: behind,
        total_commits: ahead.length,
        commits: ahead.map((x) => commitOut(c, x)),
        files: diffOut(c, r.id, common?.files ?? {}, head.files, head.sha),
      });
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/git/trees/:sha*",
    (c, p) => {
      const r = repoOf(c, p);
      const x = r && (resolve(c.sim, r, p.sha) ?? Object.values(c.sim.table("commits")).find((y) => y.repo === r.id && treeSha(y.files) === p.sha));
      if (!x) return notFound();
      const all = c.q.has("recursive");
      const row = (path: string, blob?: string) => {
        const e = entryOut(c, r.id, path, x.sha, blob);
        return { path, mode: blob ? "100644" : "040000", type: blob ? "blob" : "tree", sha: e.sha, ...(blob ? { size: e.size } : {}), url: e.git_url };
      };
      const walk = (dir: string): Json[] => folder(x.files, dir).flatMap(([path, blob]) => (blob || !all ? [row(path, blob)] : [row(path), ...walk(path)]));
      const id = treeSha(x.files);
      return ok({ sha: id, url: `${c.base}/repos/${r.id}/git/trees/${id}`, tree: walk(""), truncated: false });
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/git/blobs/:sha",
    (c, p) => {
      const r = repoOf(c, p);
      if (!r || !Object.values(c.sim.table("commits")).some((x) => x.repo === r.id && Object.values(x.files).includes(p.sha))) return notFound();
      const b = c.sim.get("blobs", p.sha)!;
      return ok({ sha: b.id, node_id: `B_${b.id.slice(0, 16)}`, size: b.size, url: `${c.base}/repos/${r.id}/git/blobs/${b.id}`, content: b.content, encoding: "base64" });
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/git/ref/:ref*",
    (c, p) => {
      const { r, branch } = refIn(c, p);
      return branch ? ok(refOut(c, r!, branch)) : notFound();
    },
  ],
  [
    "PATCH",
    "/repos/:owner/:repo/git/refs/:ref*",
    (c, p) => {
      const { r, branch } = refIn(c, p);
      if (!r) return notFound();
      const bad = needWrite(c, r);
      if (bad) return bad;
      if (!branch) return unprocessable("Reference does not exist");
      const to = commitOf(c.sim, r.id, String(c.b.sha ?? ""));
      if (!to) return unprocessable("Object does not exist");
      if (!c.b.force && !history(c.sim, r.id, to.sha).some((x) => x.sha === branch.sha)) return unprocessable("Update is not a fast forward");
      push(c, r, branch, to.sha);
      return ok(refOut(c, r, branch));
    },
  ],
  [
    "DELETE",
    "/repos/:owner/:repo/git/refs/:ref*",
    (c, p) => {
      const { r, branch } = refIn(c, p);
      if (!r) return notFound();
      const bad = needWrite(c, r);
      if (bad) return bad;
      if (!branch) return unprocessable("Reference does not exist");
      if (branch.name === r.default_branch) return unprocessable("Cannot delete the default branch");
      for (const i of Object.values(c.sim.table("issues")).filter((x) => x.repo === r.id && x.is_pr && x.head === branch.name && !x.head_sha)) {
        Object.assign(i, { head_sha: branch.sha, base_sha: pullShas(c.sim, i).base });
        if (i.state !== "open") continue;
        // GitHub closes a pull request whose branch is deleted.
        Object.assign(i, { state: "closed", closed_at: iso(c.sim.now()), closed_by: c.me!.login });
        event(c, r, "pull_request", { action: "closed", number: i.number, pull_request: pullOut(c, i) });
      }
      delete c.sim.table("branches")[branch.id];
      event(c, r, "delete", { ref: branch.name, ref_type: "branch", pusher_type: "user" });
      return { status: 204, body: "" };
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/pulls/:number/files",
    (c, p) => {
      const { i } = issueIn(c, p);
      return i?.is_pr ? paginate(c, pullFiles(c, i)) : notFound();
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/pulls/:number/commits",
    (c, p) => {
      const { i } = issueIn(c, p);
      if (!i?.is_pr) return notFound();
      const { base, head } = pullShas(c.sim, i);
      return paginate(c, commitsBetween(c.sim, i.repo, base, head).map((x) => commitOut(c, x)));
    },
  ],
];

// ---------- helpers ----------

/** What every helper needs; scenarios build one without a real request. */
type Ctx = { sim: Sim; me: Json | null; base: string };

function paginate(c: C, rows: Json[]): Res {
  const per = Math.max(1, Math.min(Number(c.q.get("per_page") ?? 30) || 30, 100));
  const pageNo = Math.max(1, Number(c.q.get("page") ?? 1) || 1);
  const last = Math.max(1, Math.ceil(rows.length / per));
  const links: string[] = [];
  const link = (p: number, rel: string) => {
    const q = new URLSearchParams(c.q);
    q.set("per_page", String(per));
    q.set("page", String(p));
    links.push(`<${c.base}${c.req.path}?${q}>; rel="${rel}"`);
  };
  if (pageNo > 1) {
    link(pageNo - 1, "prev");
    link(1, "first");
  }
  if (pageNo < last) {
    link(pageNo + 1, "next");
    link(last, "last");
  }
  return ok(rows.slice((pageNo - 1) * per, pageNo * per), 200, links.length ? { link: links.join(", ") } : undefined);
}

function canWrite(r: Json, me: Json | null) {
  return !!me && (me.login === r.owner || r.maintainers.includes(me.login) || r.collaborators.includes(me.login));
}

function repoOf(c: C, p: Json): Json | undefined {
  const r = c.sim.get("repos", `${p.owner}/${p.repo}`);
  // Private repos are invisible to strangers: GitHub answers 404, not 403.
  if (r?.private && !canWrite(r, c.me)) return undefined;
  return r;
}

const needAuth = (c: C) => (c.me ? undefined : fail(401, "Requires authentication"));
const needWrite = (c: C, r: Json) => needAuth(c) ?? (canWrite(r, c.me) ? undefined : fail(403, "Resource not accessible by personal access token"));

function ensureLabel(sim: Sim, repo: string, name: string) {
  const key = `${repo}:${name}`;
  return sim.get("labels", key) ?? sim.put("labels", { id: key, repo, name, num: sim.next("gh_num") + 1000, node_id: sim.id("LA", 16), color: "ededed", description: null });
}

function event(c: Ctx, repo: Json, name: string, payload: Json) {
  const body = { ...payload, repository: repoOut(c.sim, repo, null, c.base), sender: c.me ? userOut(c.me, c.base) : null };
  const hooks = Object.values(c.sim.table("hooks")).filter((h) => h.repo === repo.id && h.active && (h.events.includes("*") || h.events.includes(name)));
  const targets: { url: string; secret?: string }[] = [...hooks.map((h) => ({ url: h.config.url, secret: h.config.secret })), ...c.sim.forwards.map((url) => ({ url, secret: GITHUB_WEBHOOK_SECRET }))];
  c.sim.emit(
    payload.action ? `${name}.${payload.action}` : name,
    body,
    targets.map((t) => ({
      url: t.url,
      headers: (raw: string) => ({ "x-github-event": name, "x-github-delivery": randomUUID(), ...(t.secret ? { "x-hub-signature-256": `sha256=${hmacHex(t.secret, raw)}` } : {}) }),
    })),
  );
}

function labelNames(v: Json): string[] {
  return (Array.isArray(v) ? v : []).map((l: Json) => (typeof l === "string" ? l : l?.name)).filter(Boolean);
}

function assigneesOf(c: C, r: Json, b: Json, kind: string): string[] | Res {
  const list: string[] = [...(b.assignees ?? []), ...(b.assignee ? [b.assignee] : [])];
  for (const a of list) if (!c.sim.get("users", a) || !(r.owner === a || r.maintainers.includes(a) || r.collaborators.includes(a))) return invalid(kind, "assignees");
  return list;
}

const isRes = (v: Json): v is Res => !Array.isArray(v) && typeof v === "object" && "status" in v;

function issueIn(c: C, p: Json) {
  const r = repoOf(c, p);
  const i = r && c.sim.get("issues", issueKey(r.id, p.number));
  return { r, i };
}

// ---------- routes ----------

/** GET /users/{username}: the public profile fields on top of the simple user. */
function publicUser(c: C, u: Json) {
  const repos = Object.values(c.sim.table("repos")).filter((r) => r.owner === u.login && !r.private).length;
  return { ...userOut(u, c.base), name: u.name ?? null, company: null, blog: "", location: null, email: null, hireable: null, bio: null, twitter_username: null, public_repos: repos, public_gists: 0, followers: 0, following: 0, created_at: u.created_at ?? "2020-01-01T00:00:00Z", updated_at: u.created_at ?? "2020-01-01T00:00:00Z" };
}

const routes: Route<C>[] = [
  ...gitRoutes,
  ["GET", "/user", (c) => needAuth(c) ?? ok({ ...publicUser(c, c.me), email: c.me.email, private_gists: 0, total_private_repos: 0, owned_private_repos: 0, disk_usage: 0, collaborators: 0, two_factor_authentication: true, plan: { name: "free", space: 976562499, private_repos: 10000, collaborators: 0 } })],
  [
    "GET",
    "/users/:login",
    (c, p) => {
      const u = c.sim.get("users", p.login);
      return u ? ok(publicUser(c, u)) : notFound();
    },
  ],
  [
    "GET",
    "/rate_limit",
    (c) => {
      const used = c.sim.counters.rate ?? 0;
      const core = { limit: 5000, used, remaining: 5000 - used, reset: c.sim.nowSec() + 3600 };
      return ok({ resources: { core }, rate: core });
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo",
    (c, p) => {
      const r = repoOf(c, p);
      return r ? ok(repoOut(c.sim, r, c.me, c.base)) : notFound();
    },
  ],
  [
    "GET",
    "/user/repos",
    (c) => needAuth(c) ?? paginate(c, Object.values(c.sim.table("repos")).filter((r) => canWrite(r, c.me)).map((r) => repoOut(c.sim, r, c.me, c.base))),
  ],

  // Branches and refs
  [
    "GET",
    "/repos/:owner/:repo/branches",
    (c, p) => {
      const r = repoOf(c, p);
      if (!r) return notFound();
      const rows = Object.values(c.sim.table("branches")).filter((b) => b.repo === r.id);
      return paginate(c, rows.map((b) => ({ name: b.name, commit: { sha: b.sha, url: `${c.base}/repos/${r.id}/commits/${b.sha}` }, protected: b.name === r.default_branch })));
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/branches/:branch",
    (c, p) => {
      const r = repoOf(c, p);
      const b = r && c.sim.get("branches", `${r.id}:${p.branch}`);
      if (!b) return fail(404, "Branch not found");
      const at = `${c.base}/repos/${r.id}/branches/${encodeURIComponent(b.name)}`;
      return ok({ name: b.name, commit: commitOut(c, commitOf(c.sim, r.id, b.sha)), _links: { self: at, html: `https://github.com/${r.id}/tree/${b.name}` }, protected: b.name === r.default_branch, protection: { enabled: b.name === r.default_branch, required_status_checks: { enforcement_level: "off", contexts: [], checks: [] } }, protection_url: `${at}/protection` });
    },
  ],
  [
    "POST",
    "/repos/:owner/:repo/git/refs",
    (c, p) => {
      const r = repoOf(c, p);
      if (!r) return notFound();
      const bad = needWrite(c, r);
      if (bad) return bad;
      const m = /^refs\/heads\/(.+)$/.exec(String(c.b.ref ?? ""));
      if (!m) return unprocessable("Reference name must start with 'refs/' and have at least two slashes.");
      if (!commitOf(c.sim, r.id, c.b.sha)) return unprocessable("Object does not exist");
      if (c.sim.get("branches", `${r.id}:${m[1]}`)) return unprocessable("Reference already exists");
      const branch = c.sim.put("branches", { id: `${r.id}:${m[1]}`, repo: r.id, name: m[1], sha: c.b.sha, node_id: c.sim.id("REF", 16) });
      event(c, r, "create", { ref: m[1], ref_type: "branch", master_branch: r.default_branch });
      return ok(refOut(c, r, branch), 201);
    },
  ],

  // Labels
  [
    "GET",
    "/repos/:owner/:repo/labels",
    (c, p) => {
      const r = repoOf(c, p);
      return r ? paginate(c, Object.values(c.sim.table("labels")).filter((l) => l.repo === r.id).map((l) => labelOut(l, c.base))) : notFound();
    },
  ],
  [
    "POST",
    "/repos/:owner/:repo/labels",
    (c, p) => {
      const r = repoOf(c, p);
      if (!r) return notFound();
      const bad = needWrite(c, r);
      if (bad) return bad;
      if (!c.b.name) return invalid("Label", "name", "missing_field");
      if (c.sim.get("labels", `${r.id}:${c.b.name}`)) return invalid("Label", "name", "already_exists");
      const color = String(c.b.color ?? "ededed").replace(/^#/, "");
      if (!/^[0-9a-fA-F]{6}$/.test(color)) return invalid("Label", "color");
      const l = ensureLabel(c.sim, r.id, c.b.name);
      l.color = color;
      l.description = c.b.description ?? null;
      return ok(labelOut(l, c.base), 201);
    },
  ],

  // Issues
  [
    "GET",
    "/repos/:owner/:repo/issues",
    (c, p) => {
      const r = repoOf(c, p);
      if (!r) return notFound();
      const state = c.q.get("state") ?? "open";
      if (!["open", "closed", "all"].includes(state)) return invalid("Issue", "state");
      const labels = (c.q.get("labels") ?? "").split(",").filter(Boolean);
      const assignee = c.q.get("assignee");
      const creator = c.q.get("creator");
      const rows = Object.values(c.sim.table("issues"))
        .filter((i) => i.repo === r.id && (state === "all" || i.state === state) && labels.every((l) => i.labels.includes(l)))
        .filter((i) => (!assignee || (assignee === "none" ? !i.assignees.length : assignee === "*" ? i.assignees.length > 0 : i.assignees.includes(assignee))) && (!creator || i.user === creator))
        .sort((a, b) => (c.q.get("direction") === "asc" ? a.number - b.number : b.number - a.number));
      return paginate(c, rows.map((i) => issueOut(c, i)));
    },
  ],
  [
    "POST",
    "/repos/:owner/:repo/issues",
    (c, p) => {
      const r = repoOf(c, p);
      if (!r) return notFound();
      const bad = needAuth(c);
      if (bad) return bad;
      if (!String(c.b.title ?? "").trim()) return invalid("Issue", "title", "missing_field");
      const assignees = assigneesOf(c, r, c.b, "Issue");
      if (isRes(assignees)) return assignees;
      // Only people with push access can set labels and assignees; GitHub drops them silently otherwise.
      const push = canWrite(r, c.me);
      const labels = push ? labelNames(c.b.labels) : [];
      for (const l of labels) ensureLabel(c.sim, r.id, l);
      const n = c.sim.next(`num:${r.id}`);
      const i = c.sim.put("issues", {
        id: issueKey(r.id, n),
        repo: r.id,
        number: n,
        num: c.sim.next("gh_num") + 100000,
        node_id: c.sim.id("I_kw", 16),
        title: String(c.b.title),
        body: c.b.body ?? null,
        state: "open",
        state_reason: null,
        user: c.me.login,
        labels,
        assignees: push ? assignees : [],
        created_at: iso(c.sim.now()),
        updated_at: iso(c.sim.now()),
        closed_at: null,
        is_pr: false,
      });
      const out = issueOut(c, i);
      event(c, r, "issues", { action: "opened", issue: out });
      return ok(out, 201, { location: out.url });
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/issues/:number",
    (c, p) => {
      const { i } = issueIn(c, p);
      return i ? ok(issueOut(c, i)) : notFound();
    },
  ],
  [
    "PATCH",
    "/repos/:owner/:repo/issues/:number",
    (c, p) => {
      const { r, i } = issueIn(c, p);
      if (!i) return notFound();
      const bad = needAuth(c);
      if (bad) return bad;
      if (i.user !== c.me.login && !canWrite(r, c.me)) return fail(403, "Resource not accessible by personal access token");
      if ("title" in c.b && !String(c.b.title ?? "").trim()) return invalid("Issue", "title", "missing_field");
      if (c.b.state && !["open", "closed"].includes(c.b.state)) return invalid("Issue", "state");
      if (c.b.state_reason && !["completed", "not_planned", "reopened", "duplicate"].includes(c.b.state_reason)) return invalid("Issue", "state_reason");
      const assignees = assigneesOf(c, r, c.b, "Issue");
      if (isRes(assignees)) return assignees;
      const actions: string[] = [];
      if ("title" in c.b || "body" in c.b) actions.push("edited");
      if ("title" in c.b) i.title = String(c.b.title);
      if ("body" in c.b) i.body = c.b.body;
      if ("labels" in c.b) {
        i.labels = labelNames(c.b.labels);
        for (const l of i.labels) ensureLabel(c.sim, r.id, l);
      }
      if ("assignees" in c.b || "assignee" in c.b) i.assignees = assignees;
      if (c.b.state && c.b.state !== i.state) {
        i.state = c.b.state;
        i.closed_at = i.state === "closed" ? iso(c.sim.now()) : null;
        i.closed_by = i.state === "closed" ? c.me?.login ?? null : null;
        i.state_reason = i.state === "closed" ? (c.b.state_reason ?? "completed") : "reopened";
        actions.push(i.state === "closed" ? "closed" : "reopened");
      }
      i.updated_at = iso(c.sim.now());
      const kind = i.is_pr ? "pull_request" : "issue";
      for (const action of actions) event(c, r, i.is_pr ? "pull_request" : "issues", { action, [kind]: i.is_pr ? pullOut(c, i) : issueOut(c, i) });
      return ok(issueOut(c, i));
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/issues/:number/comments",
    (c, p) => {
      const { i } = issueIn(c, p);
      return i ? paginate(c, Object.values(c.sim.table("comments")).filter((x) => x.issue === i.id).map((x) => commentOut(c, x))) : notFound();
    },
  ],
  [
    "POST",
    "/repos/:owner/:repo/issues/:number/comments",
    (c, p) => {
      const { r, i } = issueIn(c, p);
      if (!i) return notFound();
      const bad = needAuth(c);
      if (bad) return bad;
      if (!String(c.b.body ?? "").trim()) return invalid("IssueComment", "body", "missing_field");
      if (String(c.b.body).length > 65536) return unprocessable("Body is too long (maximum is 65536 characters)");
      const num = c.sim.next("gh_num") + 2_000_000;
      const x = c.sim.put("comments", { id: String(num), num, node_id: c.sim.id("IC_kw", 16), issue: i.id, repo: r.id, number: i.number, body: String(c.b.body), user: c.me.login, created_at: iso(c.sim.now()), updated_at: iso(c.sim.now()) });
      i.updated_at = iso(c.sim.now());
      const out = commentOut(c, x);
      event(c, r, "issue_comment", { action: "created", issue: issueOut(c, i), comment: out });
      return ok(out, 201);
    },
  ],
  [
    "PATCH",
    "/repos/:owner/:repo/issues/comments/:id",
    (c, p) => {
      const r = repoOf(c, p);
      const x = r && c.sim.get("comments", p.id);
      if (!x || x.repo !== r.id) return notFound();
      const bad = needAuth(c);
      if (bad) return bad;
      if (x.user !== c.me.login && !canWrite(r, c.me)) return fail(403, "Resource not accessible by personal access token");
      if (!String(c.b.body ?? "").trim()) return invalid("IssueComment", "body", "missing_field");
      x.body = String(c.b.body);
      x.updated_at = iso(c.sim.now());
      return ok(commentOut(c, x));
    },
  ],
  [
    "DELETE",
    "/repos/:owner/:repo/issues/comments/:id",
    (c, p) => {
      const r = repoOf(c, p);
      const x = r && c.sim.get("comments", p.id);
      if (!x || x.repo !== r.id) return notFound();
      const bad = needAuth(c);
      if (bad) return bad;
      if (x.user !== c.me.login && !canWrite(r, c.me)) return fail(403, "Resource not accessible by personal access token");
      delete c.sim.table("comments")[x.id];
      return { status: 204, body: "" };
    },
  ],
  [
    "POST",
    "/repos/:owner/:repo/issues/:number/labels",
    (c, p) => {
      const { r, i } = issueIn(c, p);
      if (!i) return notFound();
      const bad = needWrite(c, r);
      if (bad) return bad;
      const names = labelNames(Array.isArray(c.b) ? c.b : c.b.labels);
      if (!names.length) return invalid("Label", "labels", "missing_field");
      for (const n of names) {
        const l = ensureLabel(c.sim, r.id, n);
        if (i.labels.includes(n)) continue;
        i.labels.push(n);
        event(c, r, i.is_pr ? "pull_request" : "issues", { action: "labeled", label: labelOut(l, c.base), [i.is_pr ? "pull_request" : "issue"]: issueOut(c, i) });
      }
      return ok(i.labels.map((n: string) => labelOut(c.sim.get("labels", `${r.id}:${n}`), c.base)));
    },
  ],
  [
    "DELETE",
    "/repos/:owner/:repo/issues/:number/labels/:name",
    (c, p) => {
      const { r, i } = issueIn(c, p);
      if (!i) return notFound();
      const bad = needWrite(c, r);
      if (bad) return bad;
      if (!i.labels.includes(p.name)) return fail(404, "Label does not exist");
      i.labels = i.labels.filter((n: string) => n !== p.name);
      return ok(i.labels.map((n: string) => labelOut(c.sim.get("labels", `${r.id}:${n}`), c.base)));
    },
  ],

  // Pull requests
  [
    "GET",
    "/repos/:owner/:repo/pulls",
    (c, p) => {
      const r = repoOf(c, p);
      if (!r) return notFound();
      const state = c.q.get("state") ?? "open";
      const head = c.q.get("head");
      const base = c.q.get("base");
      const rows = Object.values(c.sim.table("issues"))
        .filter((i) => i.repo === r.id && i.is_pr && (state === "all" || i.state === state))
        .filter((i) => (!head || head === `${r.owner}:${i.head}` || head === i.head) && (!base || i.base === base))
        .sort((a, b) => b.number - a.number);
      return paginate(c, rows.map((i) => simplePull(pullOut(c, i))));
    },
  ],
  [
    "POST",
    "/repos/:owner/:repo/pulls",
    (c, p) => {
      const r = repoOf(c, p);
      if (!r) return notFound();
      const bad = needAuth(c);
      if (bad) return bad;
      if (!String(c.b.title ?? "").trim()) return invalid("PullRequest", "title", "missing_field");
      const head = String(c.b.head ?? "").replace(/^[^:]+:/, "");
      const base = String(c.b.base ?? "");
      if (!head) return invalid("PullRequest", "head", "missing_field");
      if (!base) return invalid("PullRequest", "base", "missing_field");
      if (!c.sim.get("branches", `${r.id}:${head}`)) return invalid("PullRequest", "head");
      if (!c.sim.get("branches", `${r.id}:${base}`)) return invalid("PullRequest", "base");
      const tip = (name: string) => c.sim.get("branches", `${r.id}:${name}`)!.sha;
      if (!commitsBetween(c.sim, r.id, tip(base), tip(head)).length) return { status: 422, body: { message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: `No commits between ${base} and ${head}` }], documentation_url: DOCS, status: "422" } };
      if (Object.values(c.sim.table("issues")).some((i) => i.repo === r.id && i.is_pr && i.state === "open" && i.head === head && i.base === base)) {
        return { status: 422, body: { message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: `A pull request already exists for ${r.owner}:${head}.` }], documentation_url: DOCS, status: "422" } };
      }
      const n = c.sim.next(`num:${r.id}`);
      const i = c.sim.put("issues", {
        id: issueKey(r.id, n),
        repo: r.id,
        number: n,
        num: c.sim.next("gh_num") + 100000,
        node_id: c.sim.id("PR_kw", 16),
        title: String(c.b.title),
        body: c.b.body ?? null,
        state: "open",
        state_reason: null,
        user: c.me.login,
        labels: [],
        assignees: [],
        created_at: iso(c.sim.now()),
        updated_at: iso(c.sim.now()),
        closed_at: null,
        is_pr: true,
        head,
        base,
        draft: c.b.draft === true,
        mergeable: true,
        merged_at: null,
      });
      const out = pullOut(c, i);
      event(c, r, "pull_request", { action: "opened", number: n, pull_request: out });
      return ok(out, 201);
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/pulls/:number",
    (c, p) => {
      const { i } = issueIn(c, p);
      return i?.is_pr ? ok(pullOut(c, i)) : notFound();
    },
  ],
  [
    "PATCH",
    "/repos/:owner/:repo/pulls/:number",
    (c, p) => {
      const { r, i } = issueIn(c, p);
      if (!i?.is_pr) return notFound();
      const bad = needAuth(c);
      if (bad) return bad;
      if (i.user !== c.me.login && !canWrite(r, c.me)) return fail(403, "Resource not accessible by personal access token");
      if (c.b.state && !["open", "closed"].includes(c.b.state)) return invalid("PullRequest", "state");
      if (c.b.base && !c.sim.get("branches", `${r.id}:${c.b.base}`)) return invalid("PullRequest", "base");
      if (i.merged_at && c.b.state === "open") return unprocessable("Cannot reopen a merged pull request");
      if ("title" in c.b) i.title = String(c.b.title);
      if ("body" in c.b) i.body = c.b.body;
      if (c.b.base) i.base = c.b.base;
      let action: string | undefined;
      if (c.b.state && c.b.state !== i.state) {
        i.state = c.b.state;
        i.closed_at = i.state === "closed" ? iso(c.sim.now()) : null;
        i.closed_by = i.state === "closed" ? c.me?.login ?? null : null;
        action = i.state === "closed" ? "closed" : "reopened";
      }
      i.updated_at = iso(c.sim.now());
      const out = pullOut(c, i);
      if (action) event(c, r, "pull_request", { action, number: i.number, pull_request: out });
      return ok(out);
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/pulls/:number/merge",
    (c, p) => {
      const { i } = issueIn(c, p);
      return i?.is_pr && i.merged_at ? { status: 204, body: "" } : notFound();
    },
  ],
  [
    "PUT",
    "/repos/:owner/:repo/pulls/:number/merge",
    (c, p) => {
      const { r, i } = issueIn(c, p);
      if (!i?.is_pr) return notFound();
      const bad = needWrite(c, r);
      if (bad) return bad;
      if (c.b.merge_method && !["merge", "squash", "rebase"].includes(c.b.merge_method)) return invalid("PullRequest", "merge_method");
      const { head, base: baseSha } = pullShas(c.sim, i);
      if (c.b.sha && c.b.sha !== head) return fail(409, "Head branch was modified. Review and try the merge again.");
      if (i.merged_at || i.state !== "open") return fail(405, "Pull Request is not mergeable");
      const files = i.mergeable && mergeTrees(c.sim, r.id, baseSha, head);
      if (!files) return fail(405, "Pull Request is not mergeable");
      if (i.draft) return fail(405, "Pull Request is still a draft");
      const text = (title: string, body: string) => [c.b.commit_title ?? title, c.b.commit_message ?? body].filter(Boolean).join("\n\n");
      const commits = commitsBetween(c.sim, r.id, baseSha, head);
      let tip = baseSha;
      if (c.b.merge_method === "rebase") {
        for (const x of commits.filter((y) => y.parents.length < 2)) {
          const next = mergeFiles(c.sim, parentFiles(c.sim, x), commitOf(c.sim, r.id, tip).files, x.files);
          if (!next) return fail(405, "This branch can't be rebased");
          tip = addCommit(c.sim, r.id, next, x.message, [tip], x.author, self(c)).sha;
        }
      } else if (c.b.merge_method === "squash") {
        tip = addCommit(c.sim, r.id, files, text(`${i.title} (#${i.number})`, commits.length > 1 ? commits.map((x) => `* ${x.message}`).join("\n\n") : ""), [baseSha], self(c)).sha;
      } else tip = addCommit(c.sim, r.id, files, text(`Merge pull request #${i.number} from ${r.owner}/${i.head}`, i.title), [baseSha, head], self(c)).sha;
      Object.assign(i, { merge_sha: tip, head_sha: head, base_sha: baseSha });
      push(c, r, c.sim.get("branches", `${r.id}:${i.base}`)!, tip);
      i.merged_at = iso(c.sim.now());
      i.merged_by = c.me.login;
      i.state = "closed";
      i.closed_at = i.merged_at;
      i.closed_by = c.me?.login ?? null;
      i.updated_at = i.merged_at;
      // Closing keywords in the PR body close the linked issues, as on GitHub.
      for (const m of String(i.body ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/gi)) {
        const linked = c.sim.get("issues", issueKey(r.id, m[1]));
        if (linked && !linked.is_pr && linked.state === "open") {
          linked.state = "closed";
          linked.state_reason = "completed";
          linked.closed_at = i.merged_at;
          event(c, r, "issues", { action: "closed", issue: issueOut(c, linked) });
        }
      }
      event(c, r, "pull_request", { action: "closed", number: i.number, pull_request: pullOut(c, i) });
      return ok({ sha: i.merge_sha, merged: true, message: "Pull Request successfully merged" });
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/pulls/:number/reviews",
    (c, p) => {
      const { i } = issueIn(c, p);
      return i?.is_pr ? paginate(c, Object.values(c.sim.table("reviews")).filter((x) => x.pr === i.id).map((x) => reviewOut(c, x))) : notFound();
    },
  ],
  [
    "POST",
    "/repos/:owner/:repo/pulls/:number/reviews",
    (c, p) => {
      const { r, i } = issueIn(c, p);
      if (!i?.is_pr) return notFound();
      const bad = needAuth(c);
      if (bad) return bad;
      const ev = c.b.event ?? "PENDING";
      const states: Record<string, string> = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED", PENDING: "PENDING" };
      if (!states[ev]) return invalid("PullRequestReview", "event");
      if (i.user === c.me.login && ev === "APPROVE") return unprocessable("Unprocessable Entity: Review Can not approve your own pull request");
      if (i.user === c.me.login && ev === "REQUEST_CHANGES") return unprocessable("Unprocessable Entity: Review Can not request changes on your own pull request");
      if ((ev === "REQUEST_CHANGES" || ev === "COMMENT") && !c.b.body) return unprocessable(`Unprocessable Entity: Review body is required for ${ev}`);
      const num = c.sim.next("gh_num") + 3_000_000;
      const x = c.sim.put("reviews", { id: String(num), num, pr: i.id, repo: r.id, user: c.me.login, body: c.b.body ?? "", state: states[ev], submitted_at: ev === "PENDING" ? null : iso(c.sim.now()), commit_id: pullShas(c.sim, i).head });
      const out = reviewOut(c, x);
      if (ev !== "PENDING") event(c, r, "pull_request_review", { action: "submitted", review: out, pull_request: pullOut(c, i) });
      return ok(out);
    },
  ],

  // Search
  [
    "GET",
    "/search/issues",
    (c) => {
      const q = c.q.get("q");
      if (!q) return invalid("Search", "q", "missing");
      let rows = Object.values(c.sim.table("issues")).filter((i) => {
        const r = c.sim.get("repos", i.repo);
        return !r.private || canWrite(r, c.me);
      });
      for (const t of q.match(/-?\w+:"[^"]*"|-?\w+:\S+|"[^"]*"|\S+/g) ?? []) {
        const m = /^(-?)(\w+):"?([^"]*)"?$/.exec(t);
        const neg = m?.[1] === "-";
        const key = m?.[2] ?? "";
        const val = m ? m[3] : t.replace(/"/g, "").toLowerCase();
        const test = (i: Json): boolean => {
          if (key === "repo") return i.repo === val;
          if (key === "is") return val === "issue" ? !i.is_pr : val === "pr" ? i.is_pr : val === "merged" ? !!i.merged_at : i.state === val;
          if (key === "state") return i.state === val;
          if (key === "label") return i.labels.includes(val);
          if (key === "author") return i.user === val;
          if (key === "assignee") return i.assignees.includes(val);
          if (key === "type") return val === "pr" ? i.is_pr : !i.is_pr;
          if (key === "") return `${i.title} ${i.body ?? ""}`.toLowerCase().includes(val);
          return true;
        };
        rows = rows.filter((i) => test(i) !== neg);
      }
      rows.sort((a, b) => (a.updated_at === b.updated_at ? b.number - a.number : a.updated_at < b.updated_at ? 1 : -1));
      const res = paginate(c, rows.map((i) => ({ ...issueOut(c, i), score: 1 })));
      return { ...res, body: { total_count: rows.length, incomplete_results: false, items: res.body } };
    },
  ],

  // Webhooks
  [
    "POST",
    "/repos/:owner/:repo/hooks",
    (c, p) => {
      const r = repoOf(c, p);
      if (!r) return notFound();
      const bad = needWrite(c, r);
      if (bad) return bad;
      const url = c.b.config?.url;
      if (!url) return invalid("Hook", "url", "missing_field");
      if (!/^https?:\/\//.test(url)) return invalid("Hook", "url", "custom");
      const num = c.sim.next("gh_num") + 4_000_000;
      const h = c.sim.put("hooks", { id: String(num), num, repo: r.id, active: c.b.active !== false, events: c.b.events ?? ["push"], config: { url, content_type: c.b.config.content_type ?? "json", secret: c.b.config.secret, insecure_ssl: "0" }, created_at: iso(c.sim.now()) });
      return ok(hookOut(h), 201);
    },
  ],
  [
    "GET",
    "/repos/:owner/:repo/hooks",
    (c, p) => {
      const r = repoOf(c, p);
      if (!r) return notFound();
      return needWrite(c, r) ?? paginate(c, Object.values(c.sim.table("hooks")).filter((h) => h.repo === r.id).map(hookOut));
    },
  ],
  [
    "DELETE",
    "/repos/:owner/:repo/hooks/:id",
    (c, p) => {
      const r = repoOf(c, p);
      const h = r && c.sim.get("hooks", p.id);
      if (!h || h.repo !== r.id) return notFound();
      const bad = needWrite(c, r);
      if (bad) return bad;
      delete c.sim.table("hooks")[h.id];
      return { status: 204, body: "" };
    },
  ],
];

// ---------- vendor ----------

/** null: no token; undefined: a token we can't place (Bad credentials). */
function actor(sim: Sim, req: Req): Json | null | undefined {
  const h = String(req.headers.authorization ?? "");
  if (!h) return null;
  const m = /^(?:token|bearer)\s+(\S+)$/i.exec(h);
  if (!m) return undefined;
  const as = /_as_([\w-]+)$/.exec(m[1]);
  if (as) return sim.get("users", as[1]);
  return Object.values(sim.table("users")).find((u) => u.agent);
}

function person(sim: Sim, login: string, name: string, extra: Json = {}) {
  return sim.put("users", { id: login, login, name, email: `${login}@users.noreply.example`, num: sim.next("gh_user") + 9000, node_id: sim.id("U_kg", 16), type: "User", ...extra });
}

function repo(sim: Sim, full: string, description: string, files: Record<string, string>, message: string, maintainers: string[] = [], collaborators: string[] = []) {
  const [owner, name] = full.split("/");
  const at = iso(sim.now());
  sim.put("repos", { id: full, owner, name, num: sim.next("gh_repo") + 70000, node_id: sim.id("R_kg", 16), private: false, description, default_branch: "main", maintainers, collaborators, created_at: at, updated_at: at });
  const u = sim.get("users", maintainers[0] ?? owner)!;
  const tree = Object.fromEntries(Object.entries(files).map(([path, text]) => [path, putBlob(sim, Buffer.from(text))]));
  const first = addCommit(sim, full, tree, message, [], { name: u.name, email: u.email, login: u.login });
  sim.put("branches", { id: `${full}:main`, repo: full, name: "main", sha: first.sha, node_id: sim.id("REF", 16) });
}

const WIDGETS: Record<string, string> = {
  "README.md": "# Widgets\n\nWidgets for every occasion.\n\n## Use it\n\nYou recieve one widget per call:\n\n    npm install widgets\n",
  "package.json": `${JSON.stringify({ name: "widgets", version: "1.4.0", type: "module", main: "src/cart.js" }, null, 2)}\n`,
  "src/cart.js": "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);\n}\n",
  "src/login.js": `import { exchange, authorizeUrl } from "./sso.js";

export function login(provider, returnTo) {
  return { redirect: authorizeUrl(provider, { state: encodeURIComponent(returnTo) }) };
}

export async function callback(request) {
  const { code } = request.query;
  const user = await exchange(code);
  return { redirect: "/", user };
}
`,
};

export const github: Vendor = {
  name: "github",
  title: "GitHub",
  defaultPort: 4013,
  connect: (url) => `new Octokit({ auth: "ghp_understudy", baseUrl: "${url}" })`,
  parseBody(raw) {
    return raw ? JSON.parse(raw) : {};
  },
  async handle(req, sim) {
    const me = actor(sim, req);
    if (me === undefined) return fail(401, "Bad credentials");
    const used = sim.next("rate");
    const c: C = { req, sim, b: req.body ?? {}, q: req.query, me, base: `http://${String(req.headers.host ?? `127.0.0.1:${sim.port}`)}` };
    const out = (await dispatch(routes, req.method, req.path, c)) ?? notFound();
    out.headers = { ...out.headers, "x-ratelimit-limit": "5000", "x-ratelimit-remaining": String(Math.max(0, 5000 - used)), "x-ratelimit-reset": String(sim.nowSec() + 3600), "x-ratelimit-resource": "core" };
    return out;
  },
  pageParam: { name: "per_page", default: 30 },
  rateLimit: { requests: 5000, perMs: 3_600_000, status: 403, note: "GitHub's primary limit, 5,000 requests per hour" },
  rejected(status, sim) {
    if (status === 401) return fail(401, "Bad credentials");
    if (status === 403 || status === 429) {
      return {
        status,
        body: { message: "API rate limit exceeded for user ID 1.", documentation_url: "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api", status: String(status) },
        headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(sim.nowSec() + 60) },
      };
    }
    return fail(status, status >= 500 ? "Server Error" : "Bad Request");
  },
  scenarios: {
    empty: {
      description: "The agent account octo-agent with one repo, octo-agent/sandbox, that holds only a README.",
      load(sim) {
        person(sim, "octo-agent", "Octo Agent", { agent: true });
        repo(sim, "octo-agent/sandbox", "Scratch space", { "README.md": "# sandbox\n\nScratch space\n" }, "Initial commit");
      },
    },
    widgets: {
      description: "acme/widgets: maintainer mona, contributor lin, the agent as collaborator; 3 issues (1 closed), an open PR that fixes #1, labels, a few source files, and branches with commits.",
      load(sim) {
        person(sim, "octo-agent", "Octo Agent", { agent: true });
        person(sim, "mona", "Mona Lisa");
        person(sim, "lin", "Lin Wu");
        person(sim, "acme", "Acme Corp", { type: "Organization" });
        repo(sim, "acme/widgets", "Widgets for every occasion", WIDGETS, "Start the widget shop", ["mona"], ["octo-agent"]);
        for (const [name, color] of [
          ["bug", "d73a4a"],
          ["enhancement", "a2eeef"],
          ["good first issue", "7057ff"],
        ]) ensureLabel(sim, "acme/widgets", name).color = color;
        const call = (login: string, method: string, path: string, body: Json = {}) => {
          sim.clock += 3_600_000;
          const q = new URLSearchParams();
          dispatch(routes, method, path, { req: { method, path, query: q, headers: {}, body }, sim, b: body, q, me: sim.get("users", login), base: "http://127.0.0.1" });
        };
        const edit = (login: string, branch: string, path: string, message: string, change: (text: string) => string) => {
          const main = sim.get("branches", "acme/widgets:main")!.sha;
          const blob = commitOf(sim, "acme/widgets", main).files[path];
          call(login, "POST", "/repos/acme/widgets/git/refs", { ref: `refs/heads/${branch}`, sha: main });
          call(login, "PUT", `/repos/acme/widgets/contents/${path}`, { branch, message, sha: blob, content: Buffer.from(change(bytesOf(sim, blob).toString())).toString("base64") });
        };
        edit("mona", "fix-login", "src/login.js", "Keep the state param through the SSO redirect", (t) =>
          t.replace("const { code } = request.query;", 'const { code, state } = request.query;\n  if (!state) throw new Error("the SSO redirect lost its state");').replace('redirect: "/"', "redirect: decodeURIComponent(state)"));
        edit("octo-agent", "docs-typo", "README.md", "Fix a typo in the README", (t) => t.replace("recieve", "receive"));
        call("lin", "POST", "/repos/acme/widgets/issues", { title: "Login fails with SSO", body: "After the SSO redirect I land on a blank page." });
        call("mona", "POST", "/repos/acme/widgets/issues/1/labels", { labels: ["bug"] });
        call("mona", "POST", "/repos/acme/widgets/issues/1/comments", { body: "Confirmed on staging. The callback drops the state param." });
        call("lin", "POST", "/repos/acme/widgets/issues", { title: "Add dark mode", body: "Would be great for night owls." });
        call("mona", "POST", "/repos/acme/widgets/issues/2/labels", { labels: ["enhancement", "good first issue"] });
        call("lin", "POST", "/repos/acme/widgets/issues", { title: "Typo in README", body: "'recieve' should be 'receive'." });
        call("mona", "PATCH", "/repos/acme/widgets/issues/3", { state: "closed" });
        call("mona", "POST", "/repos/acme/widgets/pulls", { title: "Fix SSO login redirect", head: "fix-login", base: "main", body: "Keeps the state param through the redirect.\n\nFixes #1" });
      },
    },
  },
};
