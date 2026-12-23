// The Linear simulator, driven only through the official @linear/sdk (its own GraphQL documents).
import { createServer } from "node:http";
import { AuthenticationLinearError, InvalidInputLinearError, LinearClient, RatelimitedLinearError } from "@linear/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hmacHex } from "../src/core/sim.ts";
import { linear as vendor, LINEAR_WEBHOOK_SECRET } from "../src/sims/linear.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let l: LinearClient;
const sim = () => env.sim("linear");

beforeAll(async () => {
  env = await boot([vendor], { linear: "roadmap" });
  l = new LinearClient({ apiKey: "lin_api_test", apiUrl: `${sim().baseUrl}/graphql` });
});
afterAll(() => env.close());
beforeEach(async () => {
  sim().forwards = [];
  await sim().reset("roadmap");
});

describe("reading", () => {
  it("resolves the viewer, teams, states and lazy relations", async () => {
    expect((await l.viewer).name).toBe("Understudy Agent");
    const teams = await l.teams();
    expect(teams.nodes.map((t) => t.key)).toEqual(["ENG"]);
    expect((await teams.nodes[0].states()).nodes.map((s) => s.name)).toEqual(["Backlog", "Todo", "In Progress", "In Review", "Done", "Canceled"]);
    const issue = await l.issue("ENG-1");
    expect(issue.title).toBe("CSV export times out over 50 MB");
    expect(issue.createdAt).toBeInstanceOf(Date);
    expect((await issue.state)?.name).toBe("In Progress");
    expect((await issue.assignee)?.name).toBe("Ben Ortiz");
    expect((await issue.labels()).nodes.map((x) => x.name)).toEqual(["Bug"]);
    expect((await issue.children()).nodes.map((x) => x.identifier)).toEqual(["ENG-2"]);
    expect((await issue.comments()).nodes[0].body).toContain("60 MB");
  });

  it("filters, orders and pages issues", async () => {
    const urgentBugs = await l.issues({ filter: { priority: { eq: 1 }, labels: { name: { eq: "Bug" } } } });
    expect(urgentBugs.nodes.map((i) => i.identifier).sort()).toEqual(["ENG-1", "ENG-5"]);
    const open = await l.issues({ filter: { state: { type: { nin: ["completed", "canceled"] } }, assignee: { name: { eq: "Ben Ortiz" } } } });
    expect(open.nodes).toHaveLength(2);
    const either = await l.issues({ filter: { or: [{ title: { containsIgnoreCase: "sso" } }, { estimate: { gte: 5 } }] } });
    expect(either.nodes.map((i) => i.identifier).sort()).toEqual(["ENG-1", "ENG-3"]);
    const page = await l.issues({ first: 2 });
    expect(page.nodes).toHaveLength(2);
    expect(page.pageInfo.hasNextPage).toBe(true);
    expect((await page.fetchNext()).nodes).toHaveLength(4);
    expect((await l.searchIssues("double-charge")).nodes.map((i) => i.identifier)).toEqual(["ENG-5"]);
  });
});

describe("writing", () => {
  it("creates, updates, comments on and archives issues", async () => {
    const team = (await l.teams()).nodes[0];
    const done = (await team.states()).nodes.find((s) => s.name === "Done")!;
    const created = await l.createIssue({ teamId: team.id, title: "Flaky checkout test", priority: 3, estimate: 2 });
    expect(created.success).toBe(true);
    const issue = (await created.issue)!;
    expect(issue.identifier).toBe("ENG-6");
    expect((await issue.state)?.name).toBe("Todo");
    await l.updateIssue(issue.id, { stateId: done.id });
    const after = await l.issue(issue.id);
    expect((await after.state)?.type).toBe("completed");
    expect(after.completedAt).toBeInstanceOf(Date);
    await l.createComment({ issueId: issue.id, body: "Fixed by retrying the network call." });
    expect((await after.comments()).nodes).toHaveLength(1);
    await l.archiveIssue(issue.id);
    expect((await l.issues()).nodes.map((i) => i.identifier)).not.toContain("ENG-6");
  });

  it("returns Linear's typed errors", async () => {
    const team = (await l.teams()).nodes[0];
    await expect(l.createIssue({ teamId: team.id, title: "   " })).rejects.toBeInstanceOf(InvalidInputLinearError);
    await expect(l.createIssue({ teamId: team.id, title: "x", priority: 9 })).rejects.toBeInstanceOf(InvalidInputLinearError);
    await expect(l.createIssue({ teamId: "00000000-0000-4000-a000-000000000000", title: "x" })).rejects.toBeInstanceOf(InvalidInputLinearError);
    await expect(l.issue("ENG-999")).rejects.toBeInstanceOf(InvalidInputLinearError);
    await expect(new LinearClient({ apiKey: "nope", apiUrl: `${sim().baseUrl}/graphql` }).viewer).rejects.toBeInstanceOf(AuthenticationLinearError);
    await ctl(sim(), "POST", "/network", { profile: { "POST /graphql": { reject: { on_calls: [1], status: 429 } } } });
    await expect(l.viewer).rejects.toBeInstanceOf(RatelimitedLinearError);
  });
});

describe("webhooks", () => {
  it("signs deliveries with Linear-Signature", async () => {
    const got: { sig: string; body: string }[] = [];
    const hook = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        got.push({ sig: String(req.headers["linear-signature"]), body });
        res.end("ok");
      });
    });
    await new Promise<void>((ok) => hook.listen(0, "127.0.0.1", ok));
    try {
      sim().forwards = [`http://127.0.0.1:${(hook.address() as { port: number }).port}/linear`];
      await l.createIssue({ teamId: (await l.teams()).nodes[0].id, title: "Hooked" });
      await ctl(sim(), "POST", "/settle");
      expect(JSON.parse(got[0].body)).toMatchObject({ action: "create", type: "Issue", data: { title: "Hooked", identifier: "ENG-6" } });
      expect(got[0].sig).toBe(hmacHex(LINEAR_WEBHOOK_SECRET, got[0].body));
    } finally {
      hook.close();
    }
  });
});
