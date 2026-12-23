// The GitHub simulator, driven only through the official @octokit/rest client.
import { createServer } from "node:http";
import { Octokit } from "@octokit/rest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hmacHex } from "../src/core/sim.ts";
import { github as vendor } from "../src/sims/github.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
const sim = () => env.sim("github");
const kit = (auth?: string) => new Octokit({ auth, baseUrl: sim().baseUrl, log: { debug() {}, info() {}, warn() {}, error() {} } });
let agent: Octokit;
let mona: Octokit;
const repo = { owner: "acme", repo: "widgets" };

async function status(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as { status: number; response: { data: { message: string; errors?: unknown[] } } };
  return { status: e.status, message: e.response?.data?.message, errors: e.response?.data?.errors };
}

beforeAll(async () => {
  env = await boot([vendor], { github: "widgets" });
  agent = kit("ghp_agent");
  mona = kit("ghp_x_as_mona");
});
afterAll(() => env.close());
beforeEach(async () => {
  sim().forwards = [];
  sim().setNetwork({});
  await sim().reset("widgets");
});

describe("repos and auth", () => {
  it("reads the repo and the authenticated user", async () => {
    const { data: r } = await agent.repos.get(repo);
    expect(r.full_name).toBe("acme/widgets");
    expect(r.open_issues_count).toBe(3);
    expect(r.permissions?.push).toBe(true);
    expect((await agent.users.getAuthenticated()).data.login).toBe("octo-agent");
    expect(await status(kit().users.getAuthenticated())).toMatchObject({ status: 401, message: "Requires authentication" });
    expect(await status(agent.repos.get({ owner: "acme", repo: "nope" }))).toMatchObject({ status: 404, message: "Not Found" });
    const branches = await agent.repos.listBranches(repo);
    expect(branches.data.map((b) => b.name)).toEqual(["main", "fix-login", "docs-typo"]);
  });
});

describe("issues", () => {
  it("lists issues with PRs mixed in, as GitHub does", async () => {
    const open = await agent.issues.listForRepo(repo);
    expect(open.data.map((i) => [i.number, !!i.pull_request])).toEqual([
      [4, true],
      [2, false],
      [1, false],
    ]);
    const bugs = await agent.issues.listForRepo({ ...repo, labels: "bug" });
    expect(bugs.data.map((i) => i.title)).toEqual(["Login fails with SSO"]);
    expect((await agent.issues.listForRepo({ ...repo, state: "all" })).data).toHaveLength(4);
  });

  it("creates, comments, labels and closes", async () => {
    const { data: i } = await agent.issues.create({ ...repo, title: "Flaky checkout test", body: "Fails 1 in 5 runs", labels: ["bug", "flaky"] });
    expect(i.number).toBe(5);
    expect(i.labels.map((l) => (typeof l === "string" ? l : l.name))).toEqual(["bug", "flaky"]);
    const { data: com } = await agent.issues.createComment({ ...repo, issue_number: 5, body: "Looking into it" });
    expect(com.body).toBe("Looking into it");
    expect((await agent.issues.get({ ...repo, issue_number: 5 })).data.comments).toBe(1);
    await agent.issues.removeLabel({ ...repo, issue_number: 5, name: "flaky" });
    expect(await status(agent.issues.removeLabel({ ...repo, issue_number: 5, name: "flaky" }))).toMatchObject({ status: 404, message: "Label does not exist" });
    const { data: closed } = await agent.issues.update({ ...repo, issue_number: 5, state: "closed", state_reason: "not_planned" });
    expect(closed.state).toBe("closed");
    expect(closed.state_reason).toBe("not_planned");
  });

  it("returns GitHub's 422 validation shape", async () => {
    expect(await status(agent.issues.create({ ...repo, title: "" }))).toMatchObject({ status: 422, message: "Validation Failed", errors: [{ resource: "Issue", field: "title", code: "missing_field" }] });
    expect(await status(agent.issues.create({ ...repo, title: "x", assignees: ["stranger"] }))).toMatchObject({ status: 422 });
  });

  it("drops labels from people without push access", async () => {
    const lin = kit("ghp_x_as_lin");
    const { data } = await lin.issues.create({ ...repo, title: "Feature idea", labels: ["enhancement"] });
    expect(data.labels).toEqual([]);
    expect(await status(lin.issues.addLabels({ ...repo, issue_number: data.number, labels: ["bug"] }))).toMatchObject({ status: 403 });
  });

  it("paginates with Link headers that octokit.paginate follows", async () => {
    for (let n = 0; n < 7; n++) await agent.issues.create({ ...repo, title: `bulk ${n}` });
    const first = await agent.issues.listForRepo({ ...repo, per_page: 3 });
    expect(first.headers.link).toContain('rel="next"');
    expect(await agent.paginate(agent.issues.listForRepo, { ...repo, per_page: 3 })).toHaveLength(10);
  });

  it("searches issues", async () => {
    expect((await agent.search.issuesAndPullRequests({ q: "repo:acme/widgets is:issue is:open sso" })).data.total_count).toBe(1);
    expect((await agent.search.issuesAndPullRequests({ q: "repo:acme/widgets is:pr" })).data.items.map((i) => i.number)).toEqual([4]);
    expect((await agent.search.issuesAndPullRequests({ q: "repo:acme/widgets -label:bug is:issue" })).data.total_count).toBe(2);
  });
});

describe("pull requests", () => {
  it("validates new PRs", async () => {
    expect(await status(agent.pulls.create({ ...repo, title: "x", head: "nope", base: "main" }))).toMatchObject({ status: 422, errors: [{ resource: "PullRequest", field: "head", code: "invalid" }] });
    expect(await status(agent.pulls.create({ ...repo, title: "x", head: "fix-login", base: "main" }))).toMatchObject({ status: 422, errors: [{ message: "A pull request already exists for acme:fix-login." }] });
    const { data: pr } = await agent.pulls.create({ ...repo, title: "Fix typo", head: "docs-typo", base: "main", body: "Closes #3" });
    expect(pr.number).toBe(5);
    expect(pr.head.ref).toBe("docs-typo");
    expect(pr.mergeable_state).toBe("clean");
  });

  it("reviews and merges, closing the linked issue", async () => {
    expect((await mona.pulls.get({ ...repo, pull_number: 4 })).data.user!.login).toBe("mona");
    expect(await status(mona.pulls.createReview({ ...repo, pull_number: 4, event: "APPROVE" }))).toMatchObject({ status: 422, message: expect.stringContaining("Can not approve your own pull request") });
    const { data: review } = await agent.pulls.createReview({ ...repo, pull_number: 4, event: "APPROVE", body: "LGTM" });
    expect(review.state).toBe("APPROVED");
    const { data: merged } = await agent.pulls.merge({ ...repo, pull_number: 4, merge_method: "squash" });
    expect(merged.merged).toBe(true);
    expect((await agent.pulls.get({ ...repo, pull_number: 4 })).data.merged).toBe(true);
    expect((await agent.issues.get({ ...repo, issue_number: 1 })).data.state).toBe("closed");
    expect(await status(agent.pulls.merge({ ...repo, pull_number: 4 }))).toMatchObject({ status: 405, message: "Pull Request is not mergeable" });
    expect((await agent.repos.getBranch({ ...repo, branch: "main" })).data.commit.sha).toBe(merged.sha);
  });

  it("refuses a merge when the head moved", async () => {
    expect(await status(agent.pulls.merge({ ...repo, pull_number: 4, sha: "0".repeat(40) }))).toMatchObject({ status: 409 });
  });
});

describe("webhooks and faults", () => {
  it("delivers repo webhooks signed with the hook secret", async () => {
    const got: { headers: Record<string, unknown>; body: string }[] = [];
    const hook = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        got.push({ headers: req.headers, body });
        res.end("ok");
      });
    });
    await new Promise<void>((ok) => hook.listen(0, "127.0.0.1", ok));
    try {
      await mona.repos.createWebhook({ ...repo, config: { url: `http://127.0.0.1:${(hook.address() as { port: number }).port}/gh`, secret: "s3cret", content_type: "json" }, events: ["issues", "issue_comment"] });
      await agent.issues.create({ ...repo, title: "Hook me" });
      await agent.issues.createComment({ ...repo, issue_number: 1, body: "+1" });
      await ctl(sim(), "POST", "/settle");
      expect(got.map((g) => g.headers["x-github-event"])).toEqual(["issues", "issue_comment"]);
      for (const g of got) expect(g.headers["x-hub-signature-256"]).toBe(`sha256=${hmacHex("s3cret", g.body)}`);
      expect(JSON.parse(got[0].body)).toMatchObject({ action: "opened", issue: { title: "Hook me" }, sender: { login: "octo-agent" } });
    } finally {
      hook.close();
    }
  });

  it("simulates a rate limit", async () => {
    await ctl(sim(), "POST", "/network", { profile: { "GET /repos/acme/widgets/issues": { reject: { on_calls: [1], status: 403 } } } });
    expect(await status(agent.issues.listForRepo(repo))).toMatchObject({ status: 403, message: "API rate limit exceeded for user ID 1." });
    expect((await agent.issues.listForRepo(repo)).status).toBe(200);
  });
});
