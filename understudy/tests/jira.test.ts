// The Jira simulator, driven only through jira.js, with its response schemas enforced.
import { createCloudClient } from "jira.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { jira as vendor } from "../src/sims/jira.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let j: ReturnType<typeof createCloudClient>;
const sim = () => env.sim("jira");
const adf = (text: string) => ({ type: "doc" as const, version: 1 as const, content: [{ type: "paragraph" as const, content: [{ type: "text" as const, text }] }] });

beforeAll(async () => {
  env = await boot([vendor], { jira: "sprint" });
  // "throw" makes jira.js reject any response that doesn't match Jira's documented schema.
  j = createCloudClient({ host: sim().baseUrl, auth: { type: "basic", email: "agent@harbor.example", apiToken: "understudy" }, onSchemaMismatch: "throw", retry: { maxAttempts: 1 } });
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("sprint");
});

async function status(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as { status?: number; response?: { status: number } };
  return e.status ?? e.response?.status;
}

const keys = (r: { issues?: { key?: string }[] }) => (r.issues ?? []).map((i) => i.key).sort();

describe("JQL search", () => {
  it("parses and runs JQL", async () => {
    const q = async (jql: string) => keys(await j.issueSearch.searchIssuesPost({ jql, fields: ["summary", "status"] }));
    expect(await q("project = OPS AND status = 'To Do' ORDER BY priority DESC")).toEqual(["OPS-2", "OPS-3", "OPS-5"]);
    expect(await q("assignee = currentUser()")).toEqual(["OPS-3"]);
    expect(await q("labels IN (export, sso) AND statusCategory != Done")).toEqual(["OPS-1", "OPS-2"]);
    expect(await q("text ~ 'gateway timeout'")).toEqual(["OPS-1"]);
    expect(await q("assignee IS EMPTY")).toEqual(["OPS-5", "WEB-1"]);
    expect(await q("priority >= High AND project != WEB")).toEqual(["OPS-1", "OPS-3", "OPS-4"]);
    expect(await q("duedate < 2026-01-04")).toEqual(["OPS-3"]);
    expect(await q("parent = OPS-1")).toEqual(["OPS-2"]);
    expect(await q("NOT (project = OPS OR type = Story)")).toEqual(["WEB-1"]);
  });

  it("returns ids only unless fields are asked for, and pages with tokens", async () => {
    const bare = await j.issueSearch.searchIssuesPost({ jql: "project = OPS" });
    expect(Object.keys(bare.issues![0])).toEqual(["id"]);
    const first = await j.issueSearch.searchIssuesPost({ jql: "project = OPS ORDER BY key ASC", maxResults: 2, fields: ["summary"] });
    expect(first.isLast).toBe(false);
    const second = await j.issueSearch.searchIssuesPost({ jql: "project = OPS ORDER BY key ASC", maxResults: 2, fields: ["summary"], nextPageToken: first.nextPageToken ?? undefined });
    expect(keys(second)).toEqual(["OPS-3", "OPS-4"]);
  });

  it("rejects bad JQL the way Jira does", async () => {
    expect(await status(j.issueSearch.searchIssuesPost({ jql: "projekt = OPS" }))).toBe(400);
    expect(await status(j.issueSearch.searchIssuesPost({ jql: "summary = 'unterminated" }))).toBe(400);
    expect(await status(j.issueSearch.searchIssuesPost({ jql: "status ~ Done" }))).toBe(400);
  });
});

describe("issues", () => {
  it("creates with ADF, rejects a plain-string description, edits, transitions and comments", async () => {
    // v3 rejects a plain-string description; jira.js avoids that by sending strings to v2.
    const v3 = await fetch(`${sim().baseUrl}/rest/api/3/issue`, { method: "POST", headers: { authorization: `Basic ${Buffer.from("agent@harbor.example:x").toString("base64")}`, "content-type": "application/json" }, body: JSON.stringify({ fields: { project: { key: "OPS" }, issuetype: { name: "Task" }, summary: "Plain", description: "not ADF" } }) });
    expect(v3.status).toBe(400);
    expect((await v3.json()).errors.description).toContain("Atlassian Document");
    const viaV2 = await j.issues.createIssue({ fields: { project: { key: "OPS" }, issuetype: { name: "Task" }, summary: "Plain text", description: "Written as plain text." as never } });
    expect((await j.issues.getIssue({ issueIdOrKey: viaV2.key! })).fields?.description).toMatchObject({ type: "doc" });
    await j.issues.deleteIssue({ issueIdOrKey: viaV2.key! });
    expect(await status(j.issues.createIssue({ fields: { project: { key: "NOPE" }, issuetype: { name: "Task" }, summary: "x" } }))).toBe(400);
    const made = await j.issues.createIssue({ fields: { project: { key: "OPS" }, issuetype: { name: "Bug" }, summary: "Webhook retries double-charge", description: adf("Seen twice in January."), labels: ["billing"], priority: { name: "High" } } });
    expect(made.key).toBe("OPS-7");
    await j.issues.editIssue({ issueIdOrKey: made.key!, update: { labels: [{ add: "customer" }] } });
    const done = (await j.issues.getTransitions({ issueIdOrKey: made.key! })).transitions!.find((t) => t.name === "Done")!;
    await j.issues.doTransition({ issueIdOrKey: made.key!, transition: { id: done.id! } });
    expect(await status(j.issues.doTransition({ issueIdOrKey: made.key!, transition: { id: "99" } }))).toBe(400);
    await j.issueComments.addComment({ issueIdOrKey: made.key!, body: adf("Refunded both charges.") });
    const got = await j.issues.getIssue({ issueIdOrKey: made.key! });
    expect(got.fields?.status?.name).toBe("Done");
    expect(got.fields?.resolution?.name).toBe("Done");
    expect(got.fields?.labels).toEqual(["billing", "customer"]);
    expect((await j.issueComments.getComments({ issueIdOrKey: made.key! })).total).toBe(1);
    expect((await ctl(sim(), "GET", "/events")).body.map((e: { type: string }) => e.type)).toEqual(["jira:issue_created", "jira:issue_deleted", "jira:issue_created", "jira:issue_updated", "jira:issue_updated", "comment_created"]);
  });

  it("assigns, refuses deleting a parent with sub-tasks, and 404s unknown issues", async () => {
    const ada = (await j.userSearch.findUsers({ query: "ada" }))[0];
    await j.issues.assignIssue({ issueIdOrKey: "OPS-5", accountId: ada.accountId! });
    expect((await j.issues.getIssue({ issueIdOrKey: "OPS-5", fields: ["assignee"] })).fields?.assignee?.displayName).toBe("Ada Park");
    expect(await status(j.issues.deleteIssue({ issueIdOrKey: "OPS-1" }))).toBe(400);
    await j.issues.deleteIssue({ issueIdOrKey: "OPS-1", deleteSubtasks: "true" });
    expect(await status(j.issues.getIssue({ issueIdOrKey: "OPS-2" }))).toBe(404);
    expect((await j.myself.getCurrentUser()).emailAddress).toBe("agent@harbor.example");
    expect((await j.projects.searchProjects()).values?.map((p) => p.key)).toEqual(["OPS", "WEB"]);
  });
});
