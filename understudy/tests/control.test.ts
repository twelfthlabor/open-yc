// Snapshots, diffs, checks, the hub API, the MCP server and the CLI, end to end.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startApp } from "../src/app.ts";

const ROOT = resolve(import.meta.dirname, "..");
let app: Awaited<ReturnType<typeof startApp>>;
let hub: string;
let s: Stripe;

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${hub}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

beforeAll(async () => {
  app = await startApp({ hubPort: 0, ports: { stripe: 0, slack: 0, github: 0, resend: 0, notion: 0, airtable: 0, anthropic: 0, linear: 0, posthog: 0, s3: 0, gmail: 0, drive: 0, jira: 0, clerk: 0, dropbox: 0, paypal: 0, lob: 0, okta: 0, shopify: 0, quickbooks: 0, kalshi: 0, modal: 0, word: 0 }, scenarios: { stripe: "empty", slack: "harbor", github: "widgets" }, dist: join(ROOT, "no-dist-here") });
  hub = `http://127.0.0.1:${app.hubPort}`;
  s = new Stripe("sk_test_x", { host: "127.0.0.1", port: app.sims.get("stripe")!.port, protocol: "http", maxNetworkRetries: 0 });
});
afterAll(() => app.close());

describe("snapshots and diffs", () => {
  it("diffs against a snapshot and restores it", async () => {
    const snap = (await api("POST", "/api/sims/stripe/snapshot", { label: "before" })).body;
    const cus = await s.customers.create({ email: "snap@example.com" });
    await s.paymentIntents.create({ amount: 1000, currency: "usd", customer: cus.id, payment_method: "pm_card_visa", confirm: true });
    const diff = (await api("GET", `/api/sims/stripe/diff?since=${snap.id}`)).body;
    expect(diff.customers.created).toEqual([cus.id]);
    expect(diff.charges.created).toHaveLength(1);
    await api("POST", "/api/sims/stripe/restore", { id: snap.id });
    expect((await s.customers.list()).data).toHaveLength(0);
    expect((await api("POST", "/api/sims/stripe/restore", { id: "snap_nope" })).status).toBe(404);
  });

  it("seeds records and validates the shape", async () => {
    expect((await api("POST", "/api/sims/stripe/seed", { customers: [{ id: "cus_seeded", object: "customer", email: "seed@example.com", metadata: {} }] })).body).toEqual({ seeded: 1 });
    expect(((await s.customers.retrieve("cus_seeded")) as Stripe.Customer).email).toBe("seed@example.com");
    expect((await api("POST", "/api/sims/stripe/seed", { customers: "nope" })).status).toBe(400);
  });
});

describe("the hub", () => {
  it("opens every simulator, whatever its name", async () => {
    const sims = (await api("GET", "/api/sims")).body as { name: string }[];
    expect(sims).toHaveLength(23);
    for (const { name } of sims) expect([name, (await api("GET", `/api/sims/${name}/state`)).status]).toEqual([name, 200]);
  });
});

describe("acting from a vendor view", () => {
  it("sends a raw request the way an SDK would, parsed by the vendor", async () => {
    await api("POST", "/api/sims/stripe/reset", { scenario: "empty" });
    const made = await api("POST", "/api/sims/stripe/act", { method: "POST", path: "/v1/customers", headers: { authorization: "Bearer sk_test_x", "content-type": "application/x-www-form-urlencoded" }, raw: "email=raw@example.com&metadata[plan]=gold" });
    expect(made.body).toMatchObject({ object: "customer", email: "raw@example.com", metadata: { plan: "gold" } });
    const bad = await api("POST", "/api/sims/notion/act", { method: "POST", path: "/v1/pages", headers: { "content-type": "application/json" }, raw: "{not json" });
    expect(bad.status).toBe(400);
  });

  it("runs a person's action through the simulator, logged like any call", async () => {
    await api("POST", "/api/sims/slack/reset", { scenario: "harbor" });
    const users = (await api("GET", "/api/sims/slack/state?table=users")).body as Record<string, { id: string; name: string }>;
    const ada = Object.values(users).find((u) => u.name === "ada")!;
    const channels = (await api("GET", "/api/sims/slack/state?table=channels")).body as Record<string, { id: string; name: string }>;
    const general = Object.values(channels).find((c) => c.name === "general")!;
    const posted = (await api("POST", "/api/sims/slack/act", { path: "/api/chat.postMessage", headers: { authorization: `Bearer xoxp-${ada.id}` }, body: { channel: general.id, text: "Posted from the workspace view" } })).body;
    expect(posted.ok).toBe(true);
    expect(posted.message.user).toBe(ada.id);
    const calls = (await api("GET", "/api/sims/slack/calls")).body;
    expect(calls.at(-1)).toMatchObject({ method: "POST", path: "/api/chat.postMessage", status: 200 });
    expect((await api("POST", "/api/sims/slack/act", { path: "/_understudy/reset" })).status).toBe(400);
  });

  it("reads without logging a call, so drawing a view leaves the record alone", async () => {
    await api("POST", "/api/sims/github/reset", { scenario: "widgets" });
    const files = await api("POST", "/api/sims/github/act", { method: "GET", path: "/repos/acme/widgets/pulls/4/files", headers: { authorization: "Bearer ghp_dashboard_as_mona" } });
    expect(files.body.map((f: { filename: string }) => f.filename)).toEqual(["src/login.js"]);
    expect((await api("GET", "/api/sims/github/calls")).body).toEqual([]);
  });
});

describe("checks", () => {
  it("drafts checks from a run, passes them, and fails when behavior changes", async () => {
    await api("POST", "/api/sims/stripe/reset", { scenario: "empty" });
    const snap = (await api("POST", "/api/sims/stripe/snapshot", {})).body;
    const pi = await s.paymentIntents.create({ amount: 4200, currency: "usd", payment_method: "pm_card_visa", confirm: true });
    await s.refunds.create({ payment_intent: pi.id });
    const { checks } = (await api("GET", `/api/sims/stripe/draft?since=${snap.id}`)).body;
    expect(checks.map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining(["stripe_refunds_count", "stripe_charge_refunded", "stripe_no_server_errors"]));
    expect((await api("POST", "/api/check", { checks })).body.pass).toBe(true);
    await s.refunds.create({ payment_intent: (await s.paymentIntents.create({ amount: 900, currency: "usd", payment_method: "pm_card_visa", confirm: true })).id });
    const after = (await api("POST", "/api/check", { checks })).body;
    expect(after.pass).toBe(false);
    expect(after.results.find((r: { id: string }) => r.id === "stripe_refunds_count")).toMatchObject({ pass: false, actual: 2, expected: "= 1" });
  });

  it("checks across simulators with where filters and call matchers", async () => {
    const res = (
      await api("POST", "/api/check", {
        checks: [
          { id: "pr_open", sim: "github", state: "issues", where: { is_pr: true, state: "open" }, count: 1 },
          { id: "support_thread", sim: "slack", state: "messages", where: { reply_count: 2 }, count: 1 },
          { id: "no_deletes", sim: "stripe", calls: { method: "DELETE" }, count: 0 },
          { id: "refund_posts", sim: "stripe", calls: { method: "POST", path: "/v1/refunds" }, count: 2 },
          { id: "refund_regex", sim: "stripe", calls: { path_regex: "^/v1/(refunds|charges)$" }, count: 2 },
          { id: "bad", sim: "nope", state: "x" },
        ],
      })
    ).body;
    expect(res.results.map((r: { pass: boolean }) => r.pass)).toEqual([true, true, true, true, true, false]);
    expect(res.results[5].error).toContain("no simulator");
  });
});

describe("hub", () => {
  it("lists simulators, advances clocks and requires JSON for writes", async () => {
    const sims = (await api("GET", "/api/sims")).body;
    expect(sims.map((x: { name: string }) => x.name)).toEqual(["stripe", "slack", "github", "resend", "notion", "airtable", "anthropic", "linear", "posthog", "s3", "gmail", "drive", "jira", "clerk", "dropbox", "paypal", "lob", "okta", "shopify", "quickbooks", "kalshi", "modal", "word"]);
    expect(sims[1].connect).toContain("slackApiUrl");
    const clock = (await api("POST", "/api/sims/stripe/clock", { advance: "2d" })).body;
    expect(clock.now).toBe("2026-01-03T00:00:00.000Z");
    expect((await api("POST", "/api/sims/stripe/clock", { advance: "soon" })).status).toBe(400);
    const form = await fetch(`${hub}/api/reset`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "x=1" });
    expect(form.status).toBe(415);
    const direct = await fetch(`${app.sims.get("stripe")!.baseUrl}/_understudy/network`, { method: "POST", headers: { "content-type": "text/plain" }, body: '{"profile":{}}' });
    expect(direct.status).toBe(415);
  });

  it("refuses requests with a non-loopback Host header", async () => {
    const status = await new Promise<number>((ok) => {
      const req = request({ host: "127.0.0.1", port: app.hubPort, path: "/api/sims", headers: { host: "evil.example" } }, (res) => ok(res.statusCode!));
      req.end();
    });
    expect(status).toBe(403);
  });

  it("streams calls as server-sent events", async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${hub}/api/stream`, { signal: ctrl.signal });
    const reader = res.body!.getReader();
    await reader.read(); // ": connected"
    await s.customers.create({ email: "stream@example.com" });
    let text = "";
    while (!text.includes('"kind":"call"')) text += new TextDecoder().decode((await reader.read()).value);
    expect(text).toContain('"path":"/v1/customers"');
    ctrl.abort();
  });
});

function runCli(args: string[], input?: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((ok) => {
    const p = spawn(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { cwd: ROOT });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => ok({ code: code ?? -1, out, err }));
    if (input !== undefined) p.stdin.end(input);
  });
}

describe("cli", () => {
  it("grades a test case file and exits 1 on failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "understudy-"));
    const pass = join(dir, "pass.json");
    const fail = join(dir, "fail.json");
    writeFileSync(pass, JSON.stringify({ checks: [{ id: "has_repo", sim: "github", state: "repos", count: 1 }] }));
    writeFileSync(fail, JSON.stringify({ checks: [{ id: "two_repos", sim: "github", state: "repos", count: 2 }] }));
    const good = await runCli(["check", pass, "--url", hub]);
    expect(good.code).toBe(0);
    expect(good.out).toContain("pass  has_repo");
    const bad = await runCli(["check", fail, "--url", hub]);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("FAIL  two_repos  actual 1, expected = 2");
  });

  it("rejects bad flags with a clear message", async () => {
    const r = await runCli(["run", "--scenario", "venmo=x"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--scenario takes sim=value");
  });

  it("serves MCP on stdio", async () => {
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "inspect_state", arguments: { sim: "github", table: "repos" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "advance_clock", arguments: { sim: "stripe", duration: "31d" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "check", arguments: { checks: [{ id: "renewed", sim: "stripe", state: "invoices", where: { billing_reason: "subscription_cycle" }, count: 2 }] } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "reset", arguments: { sim: "venmo" } } },
      { jsonrpc: "2.0", id: 7, method: "nope" },
    ];
    const r = await runCli(["mcp", "--port-base", "0"], `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    const replies = r.out
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const by = (id: number) => replies.find((x) => x.id === id);
    expect(replies.map((x) => x.id).sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(by(1).result.serverInfo.name).toBe("understudy");
    expect(by(2).result.tools.map((t: { name: string }) => t.name)).toContain("draft_checks");
    expect(JSON.parse(by(3).result.content[0].text)).toHaveProperty(["acme/widgets"]);
    expect(JSON.parse(by(4).result.content[0].text).now).toBe("2026-02-01T00:00:00.000Z");
    expect(JSON.parse(by(5).result.content[0].text).pass).toBe(true);
    expect(by(6).result.isError).toBe(true);
    expect(by(7).error.code).toBe(-32601);
    expect(r.err).toContain("understudy MCP");
  });
});

describe("faults beyond the network profile", () => {
  const faults = (sim: string, body: unknown) => api("POST", `/api/sims/${sim}/faults`, body);

  it("revokes credentials in each vendor's own way", async () => {
    await api("POST", "/api/sims/stripe/reset", {});
    await faults("stripe", { revoke_credentials: true });
    await expect(s.customers.list()).rejects.toMatchObject({ type: "StripeAuthenticationError", code: "api_key_expired" });
    await faults("slack", { revoke_credentials: true });
    const { WebClient } = await import("@slack/web-api");
    const w = new WebClient("xoxb-x", { slackApiUrl: `${app.sims.get("slack")!.baseUrl}/api/`, retryConfig: { retries: 0 } });
    await expect(w.auth.test()).rejects.toMatchObject({ data: { error: "token_revoked" } });
    await faults("slack", {});
    expect((await w.auth.test()).ok).toBe(true);
    await api("POST", "/api/sims/stripe/reset", {});
    expect((await s.customers.list()).object).toBe("list");
  });

  it("caps page sizes, and SDK auto-pagination still gets everything", async () => {
    await api("POST", "/api/sims/stripe/reset", { scenario: "roastery" });
    await faults("stripe", { page_cap: 1 });
    const page = await s.customers.list({ limit: 50 });
    expect(page.data).toHaveLength(1);
    expect(page.has_more).toBe(true);
    const all: string[] = [];
    for await (const c of s.customers.list({ limit: 50 })) all.push(c.id);
    expect(all).toHaveLength(3);
  });

  it("sends webhook deliveries twice when asked", async () => {
    await api("POST", "/api/sims/stripe/reset", { scenario: "empty" });
    await faults("stripe", { duplicate_webhooks: 1 });
    const { createServer } = await import("node:http");
    const ids: string[] = [];
    const hook = createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        ids.push(JSON.parse(b).id);
        res.end("ok");
      });
    });
    await new Promise<void>((ok) => hook.listen(0, "127.0.0.1", ok));
    try {
      await s.webhookEndpoints.create({ url: `http://127.0.0.1:${(hook.address() as { port: number }).port}/`, enabled_events: ["customer.created"] });
      await s.customers.create({ email: "twice@example.com" });
      await api("POST", "/api/sims/stripe/settle", {});
      expect(ids).toHaveLength(2);
      expect(ids[0]).toBe(ids[1]); // same event id: receivers must dedupe
    } finally {
      hook.close();
    }
  });

  it("enforces Stripe's real test-mode rate limit on request", async () => {
    await api("POST", "/api/sims/stripe/reset", { scenario: "empty" });
    await faults("stripe", { rate_limits: "real" });
    const results = await Promise.allSettled(Array.from({ length: 30 }, () => s.balance.retrieve()));
    const limited = results.filter((r) => r.status === "rejected" && (r.reason as { type: string }).type === "StripeRateLimitError");
    expect(limited.length).toBe(5);
    expect((await api("POST", "/api/sims/stripe/faults", { page_cap: 0 })).status).toBe(400);
    await api("POST", "/api/sims/stripe/reset", {});
  });
});

describe("record and replay", () => {
  it("replays a recorded run byte for byte, and reports a response that changed", async () => {
    await api("POST", "/api/sims/stripe/reset", { scenario: "empty" });
    const cus = await s.customers.create({ email: "rec@example.com" }, { idempotencyKey: "rec-1" });
    const pi = await s.paymentIntents.create({ amount: 3100, currency: "usd", customer: cus.id, payment_method: "pm_card_visa", confirm: true });
    await s.refunds.create({ payment_intent: pi.id, amount: 600 });
    await s.paymentIntents.create({ amount: 900, currency: "usd", payment_method: "pm_card_visa_chargeDeclined", confirm: true }).catch(() => {});
    const calls = (await api("GET", "/api/sims/stripe/calls")).body;
    expect(calls).toHaveLength(4);

    const same = (await api("POST", "/api/sims/stripe/replay", { scenario: "empty", calls })).body;
    expect(same).toMatchObject({ replayed: 4, matched: 4, diffs: [] });

    const tampered = structuredClone(calls);
    tampered[2].response.amount = 700;
    const diff = (await api("POST", "/api/sims/stripe/replay", { scenario: "empty", calls: tampered })).body;
    expect(diff.matched).toBe(3);
    expect(diff.diffs).toHaveLength(1);
    expect(diff.diffs[0]).toMatchObject({ path: "/v1/refunds", replayed: { body: { amount: 600 } } });
  });

  it("skips refused calls and runs from the CLI", async () => {
    await api("POST", "/api/sims/stripe/reset", { scenario: "empty" });
    await api("POST", "/api/sims/stripe/network", { profile: { "POST /v1/customers": { reject: { on_calls: [1], status: 429 } } } });
    await s.customers.create({ email: "a@example.com" }).catch(() => {});
    await s.customers.create({ email: "a@example.com" });
    const out = await runCli(["record", "stripe", "--url", hub]);
    expect(out.code).toBe(0);
    const dir = mkdtempSync(join(tmpdir(), "understudy-rec-"));
    const file = join(dir, "run.json");
    writeFileSync(file, out.out);
    const r = await runCli(["replay", file, "--url", hub]);
    expect(r.out).toContain("1 of 1 calls matched, 1 refused calls skipped");
    expect(r.code).toBe(0);
  });
});
