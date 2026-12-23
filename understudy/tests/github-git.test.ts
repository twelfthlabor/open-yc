// Files, commits, comparisons and merges in the GitHub simulator, through @octokit/rest.
import { Octokit } from "@octokit/rest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyMerge, blobSha, patchOf } from "../src/sims/github-git.ts";
import { github as vendor } from "../src/sims/github.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
const sim = () => env.sim("github");
let agent: Octokit;
const repo = { owner: "acme", repo: "widgets" };
const b64 = (s: string) => Buffer.from(s).toString("base64");
const text = (d: unknown) => Buffer.from((d as { content: string }).content, "base64").toString();
async function status(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as { status: number; response: { data: { message: string } } };
  return { status: e.status, message: e.response?.data?.message };
}

beforeAll(async () => {
  env = await boot([vendor], { github: "widgets" });
  agent = new Octokit({ auth: "ghp_agent", baseUrl: sim().baseUrl, log: { debug() {}, info() {}, warn() {}, error() {} } });
});
afterAll(() => env.close());
beforeEach(() => sim().reset("widgets"));

const branch = async (name: string, from = "main") => agent.git.createRef({ ...repo, ref: `refs/heads/${name}`, sha: (await agent.git.getRef({ ...repo, ref: `heads/${from}` })).data.object.sha });
const write = (path: string, content: string, on: string, sha?: string) => agent.repos.createOrUpdateFileContents({ ...repo, path, content: b64(content), branch: on, message: `Write ${path}`, sha });
const read = async (path: string, ref?: string) => (await agent.repos.getContent({ ...repo, path, ref })).data as { sha: string; content: string };

describe("git helpers", () => {
  it("hashes blobs as git does", () => {
    expect(blobSha(Buffer.from("hello\n"))).toBe("ce013625030ba8dba906f756967f9e9ca394464a"); // git hash-object
  });

  it("writes unified diffs", () => {
    expect(patchOf("a\nb\nc\n", "a\nB\nc\n")).toEqual({ additions: 1, deletions: 1, patch: "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c" });
    expect(patchOf("", "x\ny")).toEqual({ additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+x\n+y\n\\ No newline at end of file" });
    const long = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n") + "\n";
    const two = patchOf(long, long.replace("l1\n", "L1\n").replace("l18\n", ""));
    expect(two.patch.match(/^@@.*@@/gm)).toEqual(["@@ -1,5 +1,5 @@", "@@ -16,5 +16,4 @@"]);
  });

  it("merges edits to different lines and refuses edits to the same ones", () => {
    expect(applyMerge("a\nb\nc\nd\n", "A\nb\nc\nd\n", "a\nb\nc\nD\n")).toBe("A\nb\nc\nD\n");
    expect(applyMerge("a\nb\n", "x\nb\n", "y\nb\n")).toBeUndefined();
    expect(applyMerge("a\nb\n", "x\nb\n", "x\nb\n")).toBe("x\nb\n");
  });
});

describe("files", () => {
  it("reads files, folders, raw text and the whole tree", async () => {
    const readme = await read("README.md");
    expect(text(readme)).toContain("# Widgets");
    expect(readme.sha).toBe(blobSha(Buffer.from(readme.content, "base64")));
    const root = (await agent.repos.getContent({ ...repo, path: "" })).data as { name: string; type: string }[];
    expect(root.map((e) => [e.name, e.type])).toEqual([["README.md", "file"], ["package.json", "file"], ["src", "dir"]]);
    expect(((await agent.repos.getContent({ ...repo, path: "src" })).data as { path: string }[]).map((e) => e.path)).toEqual(["src/cart.js", "src/login.js"]);
    expect((await agent.repos.getContent({ ...repo, path: "src/login.js", mediaType: { format: "raw" } })).data).toContain("export function");
    expect((await agent.repos.getReadme(repo)).data.name).toBe("README.md");
    const { data: tree } = await agent.git.getTree({ ...repo, tree_sha: "main", recursive: "1" });
    expect(tree.tree.map((t) => `${t.type} ${t.path}`)).toEqual(["blob README.md", "blob package.json", "tree src", "blob src/cart.js", "blob src/login.js"]);
    expect(await status(read("nope.md"))).toMatchObject({ status: 404, message: "Not Found" });
    expect(await status(read("README.md", "nope"))).toMatchObject({ status: 404, message: "No commit found for the ref nope" });
  });

  it("creates, updates and deletes, asking for the current sha", async () => {
    await branch("work");
    const made = await write("docs/guide.md", "one\n", "work");
    expect(made.status).toBe(201);
    expect(made.data.commit.message).toBe("Write docs/guide.md");
    const first = made.data.content!.sha!;
    expect(await status(write("docs/guide.md", "two\n", "work"))).toEqual({ status: 422, message: 'Invalid request.\n\n"sha" wasn\'t supplied.' });
    expect(await status(write("docs/guide.md", "two\n", "work", "0".repeat(40)))).toMatchObject({ status: 409, message: `docs/guide.md does not match ${"0".repeat(40)}` });
    const updated = await write("docs/guide.md", "two\n", "work", first);
    expect(updated.status).toBe(200);
    expect(text(await read("docs/guide.md", "work"))).toBe("two\n");
    expect(text(await read("docs/guide.md", made.data.commit.sha!))).toBe("one\n");
    expect(await status(read("docs/guide.md"))).toMatchObject({ status: 404 }); // main is untouched
    const gone = await agent.repos.deleteFile({ ...repo, path: "docs/guide.md", branch: "work", message: "Remove", sha: updated.data.content!.sha! });
    expect(gone.data.content).toBeNull();
    expect(await status(read("docs/guide.md", "work"))).toMatchObject({ status: 404 });
    expect(await status(agent.repos.createOrUpdateFileContents({ ...repo, path: "x", message: "m", content: "not base64!", branch: "work" }))).toMatchObject({ status: 422, message: "content is not valid Base64" });
    expect(await status(write("x", "x", "nope"))).toMatchObject({ status: 404, message: "Branch nope not found" });
    const events = (await ctl(sim(), "GET", "/events")).body as { type: string; data: { ref: string; commits: { added: string[]; removed: string[] }[] } }[];
    const pushes = events.filter((e) => e.type === "push");
    expect(pushes.map((p) => p.data.ref)).toEqual(Array(3).fill("refs/heads/work"));
    expect(pushes[0].data.commits[0].added).toEqual(["docs/guide.md"]);
  });
});

describe("history", () => {
  it("lists commits, by path too, and shows one with its diff", async () => {
    await branch("work");
    const cart = await read("src/cart.js", "work");
    await write("src/cart.js", `${text(cart)}// note\n`, "work", cart.sha);
    const { data: log } = await agent.repos.listCommits({ ...repo, sha: "work" });
    expect(log.map((c) => c.commit.message)).toEqual(["Write src/cart.js", "Start the widget shop"]);
    expect((await agent.repos.listCommits({ ...repo, sha: "work", path: "README.md" })).data).toHaveLength(1);
    const { data: one } = await agent.repos.getCommit({ ...repo, ref: "work" });
    expect(one.stats).toEqual({ additions: 1, deletions: 0, total: 1 });
    expect(one.files![0]).toMatchObject({ filename: "src/cart.js", status: "modified" });
    expect(one.files![0].patch).toContain("+// note");
    expect(await status(agent.repos.getCommit({ ...repo, ref: "nope" }))).toMatchObject({ status: 422, message: "No commit found for SHA: nope" });
    const { data: cmp } = await agent.repos.compareCommitsWithBasehead({ ...repo, basehead: "main...work" });
    expect(cmp).toMatchObject({ status: "ahead", ahead_by: 1, behind_by: 0, total_commits: 1 });
  });

  it("moves and deletes branches", async () => {
    await branch("work");
    const { data } = await write("a.txt", "a", "work");
    const main = (await agent.git.getRef({ ...repo, ref: "heads/main" })).data.object.sha;
    expect(await status(agent.git.updateRef({ ...repo, ref: "heads/work", sha: main }))).toMatchObject({ status: 422, message: "Update is not a fast forward" });
    await agent.git.updateRef({ ...repo, ref: "heads/work", sha: main, force: true });
    expect(await status(read("a.txt", "work"))).toMatchObject({ status: 404 });
    await agent.git.updateRef({ ...repo, ref: "heads/work", sha: data.commit.sha! });
    await agent.git.deleteRef({ ...repo, ref: "heads/work" });
    expect(await status(agent.git.deleteRef({ ...repo, ref: "heads/work" }))).toMatchObject({ status: 422, message: "Reference does not exist" });
  });
});

describe("pull requests carry their commits", () => {
  it("counts and lists what changed, then merges it", async () => {
    const pr4 = { ...repo, pull_number: 4 };
    const { data: pr } = await agent.pulls.get(pr4);
    const { data: files } = await agent.pulls.listFiles(pr4);
    expect(files.map((f) => f.filename)).toEqual(["src/login.js"]);
    expect(pr).toMatchObject({ commits: 1, changed_files: 1, additions: files[0].additions, deletions: files[0].deletions, mergeable: true });
    expect((await agent.pulls.listCommits(pr4)).data[0].sha).toBe(pr.head.sha);
    const { data: merged } = await agent.pulls.merge(pr4);
    expect(text(await read("src/login.js"))).toContain("state");
    const { data: tip } = await agent.repos.getCommit({ ...repo, ref: "main" });
    expect(tip.sha).toBe(merged.sha);
    expect(tip.parents).toHaveLength(2);
    expect(tip.commit.message).toBe("Merge pull request #4 from acme/fix-login\n\nFix SSO login redirect");
    // The merged pull request still shows its own changes.
    expect((await agent.pulls.get(pr4)).data).toMatchObject({ commits: 1, changed_files: 1 });
  });

  it("squashes into one commit and rebases into each", async () => {
    for (const method of ["squash", "rebase"] as const) {
      await branch(method);
      await write(`${method}-1.txt`, "1", method);
      await write(`${method}-2.txt`, "2", method);
      const before = (await agent.repos.listCommits(repo)).data.length;
      const { data: pr } = await agent.pulls.create({ ...repo, title: `Try ${method}`, head: method, base: "main" });
      await agent.pulls.merge({ ...repo, pull_number: pr.number, merge_method: method });
      const { data: log } = await agent.repos.listCommits(repo);
      expect(log.length - before).toBe(method === "squash" ? 1 : 2);
      expect(log[0].commit.message).toBe(method === "squash" ? `Try squash (#${pr.number})\n\n* Write squash-1.txt\n\n* Write squash-2.txt` : "Write rebase-2.txt");
    }
  });

  it("reports a conflict and refuses to merge it", async () => {
    await branch("mine");
    const f = await read("README.md");
    await write("README.md", text(f).replace("# Widgets", "# Mine"), "mine", f.sha);
    const { data: pr } = await agent.pulls.create({ ...repo, title: "Mine", head: "mine", base: "main" });
    expect((await agent.pulls.get({ ...repo, pull_number: pr.number })).data.mergeable).toBe(true);
    await write("README.md", text(f).replace("# Widgets", "# Theirs"), "main", f.sha);
    expect((await agent.pulls.get({ ...repo, pull_number: pr.number })).data).toMatchObject({ mergeable: false, mergeable_state: "dirty" });
    expect(await status(agent.pulls.merge({ ...repo, pull_number: pr.number }))).toMatchObject({ status: 405, message: "Pull Request is not mergeable" });
  });

  it("needs commits to open one", async () => {
    await branch("same");
    const e = (await agent.pulls.create({ ...repo, title: "Nothing", head: "same", base: "main" }).catch((x) => x)) as { response: { data: { errors: { message: string }[] } } };
    expect(e.response.data.errors[0].message).toBe("No commits between main and same");
  });
});
