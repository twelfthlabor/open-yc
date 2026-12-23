#!/usr/bin/env node
// understudy command line.
//   run [stripe slack github resend notion airtable anthropic linear posthog s3 gmail drive jira clerk dropbox paypal lob okta shopify quickbooks kalshi modal word] start simulators and the dashboard (default ports 4010-4033)
//   check <case.json>            grade a test case against a running instance; exit 1 on failure
//   mcp [stripe slack github resend notion airtable anthropic linear posthog s3 gmail drive jira clerk dropbox paypal lob okta shopify quickbooks kalshi modal word]  start simulators in-process and speak MCP on stdio
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEMO_SCENARIOS, startApp, VENDORS } from "./app.ts";
import { runChecks } from "./core/checks.ts";
import { serveStdio } from "./mcp.ts";
import { HOSTS, loadCa, proxyEnv, startProxy } from "./proxy.ts";
import { AIRTABLE_MAC_SECRET } from "./sims/airtable.ts";
import { CLERK_WEBHOOK_SECRET } from "./sims/clerk.ts";
import { GITHUB_WEBHOOK_SECRET } from "./sims/github.ts";
import { QUICKBOOKS_VERIFIER_TOKEN } from "./sims/quickbooks.ts";
import { SHOPIFY_WEBHOOK_SECRET } from "./sims/shopify.ts";
import { LINEAR_WEBHOOK_SECRET } from "./sims/linear.ts";
import { NOTION_VERIFICATION_TOKEN } from "./sims/notion.ts";
import { RESEND_WEBHOOK_SECRET } from "./sims/resend.ts";
import { SLACK_SIGNING_SECRET } from "./sims/slack.ts";
import { FORWARD_SECRET } from "./sims/stripe.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")).version as string;

const HELP = `understudy ${VERSION}: local, stateful stand-ins for Stripe, Slack, GitHub, Resend, Notion, Airtable, Anthropic, Linear, PostHog, S3, Gmail, Google Drive, Jira, Clerk, Dropbox, PayPal, Lob, Okta, Shopify, QuickBooks, Kalshi, Modal and Word (Microsoft Graph)

Usage
  understudy run [stripe slack github resend notion airtable anthropic linear posthog s3 gmail drive jira clerk dropbox paypal lob okta shopify quickbooks kalshi modal word] start simulators and the dashboard
  understudy check <case.json>           grade checks against a running instance
  understudy mcp [stripe slack github resend notion airtable anthropic linear posthog s3 gmail drive jira clerk dropbox paypal lob okta shopify quickbooks kalshi modal word] start simulators and serve MCP on stdio
  understudy record <sim> > run.json     save a simulator's calls as a recording
  understudy replay <run.json>           replay a recording from a fresh reset; exit 1 on any difference
  understudy parity [--live] [--out report.json]
                                         check simulator responses against GitHub's published
                                         OpenAPI spec; with --live, also compare them field by
                                         field with the real public GitHub and Kalshi APIs
  understudy exec [--check case.json] [--strict] -- <command>
                                         run a command whose calls to the real API hosts
                                         (api.stripe.com, slack.com, ...) land on the simulators,
                                         with no code change; optionally grade the run after

Options for run and mcp
  --port-base N           dashboard on N, simulators on N+1 to N+23 (default 4010)
  --scenario sim=name     starting scenario, repeatable (default: roastery, harbor, widgets, newsletter, tracker, crm, support-agent, roadmap, growth, assets, inbox, team, sprint, saas, studio, shop, mailroom, workforce, store, books, markets, workspace, documents)
  --empty                 start every simulator in its "empty" scenario
  --forward sim=URL       POST every outbound event (webhook) to URL, repeatable
  --host HOST             listen address (default 127.0.0.1; anything else turns off the Host check)
  --seed N                seed for ids and fault randomness (default 42)

Options for check
  --url URL               the dashboard URL (default http://127.0.0.1:4010)
`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    "port-base": { type: "string" },
    scenario: { type: "string", multiple: true },
    empty: { type: "boolean" },
    forward: { type: "string", multiple: true },
    host: { type: "string" },
    seed: { type: "string" },
    url: { type: "string", default: "http://127.0.0.1:4010" },
    check: { type: "string" },
    strict: { type: "boolean" },
    live: { type: "boolean" },
    out: { type: "string" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
  },
});

function pairs(list: string[] = [], flag: string) {
  const out: Record<string, string[]> = {};
  for (const item of list) {
    const i = item.indexOf("=");
    const name = item.slice(0, i);
    if (i < 1 || !VENDORS[name]) throw new Error(`--${flag} takes sim=value with sim one of ${Object.keys(VENDORS).join(", ")}; got "${item}"`);
    (out[name] ??= []).push(item.slice(i + 1));
  }
  return out;
}

function appOptions(only: string[]) {
  const base = values["port-base"] === undefined ? 4010 : Number(values["port-base"]);
  if (!Number.isInteger(base) || base < 0 || base > 65512) throw new Error("--port-base must be a port number");
  const seed = values.seed === undefined ? 42 : Number(values.seed);
  if (!Number.isInteger(seed)) throw new Error("--seed must be an integer");
  const names = Object.keys(VENDORS);
  const scenarios: Record<string, string> = values.empty ? Object.fromEntries(names.map((n) => [n, "empty"])) : { ...DEMO_SCENARIOS };
  for (const [k, v] of Object.entries(pairs(values.scenario, "scenario"))) scenarios[k] = v.at(-1)!;
  const forwards = pairs(values.forward, "forward");
  for (const urls of Object.values(forwards)) for (const u of urls) if (!/^https?:\/\//.test(u)) throw new Error(`--forward URL must start with http:// or https://; got "${u}"`);
  return {
    only,
    hubPort: base,
    ports: Object.fromEntries(names.map((n, i) => [n, base === 0 ? 0 : base + 1 + i])),
    scenarios,
    forwards,
    host: values.host,
    seed,
    dist: resolve(ROOT, "dist"),
  };
}

async function run(only: string[]) {
  const app = await startApp(appOptions(only));
  const lines = [`understudy ${VERSION}`, `  dashboard  http://127.0.0.1:${app.hubPort}`, ""];
  for (const sim of app.sims.values()) {
    lines.push(`  ${sim.vendor.title.padEnd(7)} ${sim.baseUrl}   scenario: ${sim.scenario}`);
    lines.push(`          ${sim.vendor.connect(sim.baseUrl)}`);
  }
  const secrets: Record<string, string> = { stripe: FORWARD_SECRET, slack: SLACK_SIGNING_SECRET, github: GITHUB_WEBHOOK_SECRET, resend: RESEND_WEBHOOK_SECRET, notion: NOTION_VERIFICATION_TOKEN, airtable: AIRTABLE_MAC_SECRET, linear: LINEAR_WEBHOOK_SECRET, clerk: CLERK_WEBHOOK_SECRET, shopify: SHOPIFY_WEBHOOK_SECRET, quickbooks: QUICKBOOKS_VERIFIER_TOKEN };
  const fw = [...app.sims.values()].filter((s) => s.forwards.length);
  if (fw.length) {
    lines.push("", "  forwarding events");
    for (const s of fw) lines.push(`    ${s.name} -> ${s.forwards.join(", ")}   ${secrets[s.name] ? `signing secret: ${secrets[s.name]}` : "unsigned"}`);
  }
  lines.push("", "  Control API: <simulator URL>/_understudy/...   Ctrl+C to stop.");
  console.log(lines.join("\n"));
  const stop = async () => {
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function check(file: string | undefined) {
  if (!file) throw new Error("usage: understudy check <case.json>");
  const spec = JSON.parse(readFileSync(file, "utf8"));
  const res = await fetch(`${values.url.replace(/\/$/, "")}/api/check`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(spec) }).catch(() => {
    throw new Error(`can't reach understudy at ${values.url}; start it with \`understudy run\``);
  });
  const body = (await res.json()) as { results?: { id: string; pass: boolean; actual: number; expected: string; error?: string }[]; error?: string };
  if (!res.ok || !body.results) throw new Error(body.error ?? `check failed with HTTP ${res.status}`);
  for (const r of body.results) console.log(`${r.pass ? "pass" : "FAIL"}  ${r.id}  actual ${r.actual}, expected ${r.expected}${r.error ? `  (${r.error})` : ""}`);
  const failed = body.results.filter((r) => !r.pass).length;
  console.log(failed ? `\n${failed} of ${body.results.length} checks failed` : `\nall ${body.results.length} checks passed`);
  process.exitCode = failed ? 1 : 0;
}

const hubUrl = () => values.url.replace(/\/$/, "");

/** Print a simulator's call log as a replayable recording. */
async function record(sim: string | undefined) {
  if (!sim) throw new Error("usage: understudy record <stripe|slack|github> > run.json");
  const res = await fetch(`${hubUrl()}/api/sims/${sim}`).catch(() => {
    throw new Error(`can't reach understudy at ${values.url}`);
  });
  const info = (await res.json()) as { scenario?: string; error?: string };
  if (!res.ok) throw new Error(info.error ?? `HTTP ${res.status}`);
  const calls = await (await fetch(`${hubUrl()}/api/sims/${sim}/calls?limit=2000`)).json();
  console.log(JSON.stringify({ sim, scenario: info.scenario, calls }, null, 2));
}

/** Reset to the recording's scenario, resend its calls, and exit 1 if any response differs. */
async function replay(file: string | undefined) {
  if (!file) throw new Error("usage: understudy replay <run.json>");
  const rec = JSON.parse(readFileSync(file, "utf8")) as { sim: string; scenario?: string; calls: unknown[] };
  const res = await fetch(`${hubUrl()}/api/sims/${rec.sim}/replay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario: rec.scenario, calls: rec.calls }) }).catch(() => {
    throw new Error(`can't reach understudy at ${values.url}`);
  });
  const out = (await res.json()) as { replayed: number; matched: number; skipped_faulted: number; diffs: { seq: number; method: string; path: string; recorded: { status: number }; replayed: { status: number } }[]; error?: string };
  if (!res.ok) throw new Error(out.error ?? `HTTP ${res.status}`);
  for (const d of out.diffs) console.log(`DIFF  #${d.seq} ${d.method} ${d.path}  recorded ${d.recorded.status}, replayed ${d.replayed.status}`);
  console.log(`${out.matched} of ${out.replayed} calls matched${out.skipped_faulted ? `, ${out.skipped_faulted} refused calls skipped` : ""}`);
  process.exitCode = out.diffs.length ? 1 : 0;
}

/** Start on the requested ports, or on free ones if another understudy holds them. */
async function startAnywhere(only: string[]) {
  const opts = appOptions(only);
  try {
    return await startApp(opts);
  } catch (e) {
    if (!/in use/.test((e as Error).message)) throw e;
    return startApp({ ...opts, hubPort: 0, ports: Object.fromEntries(Object.keys(VENDORS).map((n) => [n, 0])) });
  }
}

async function exec(command: string[]) {
  if (!command.length) throw new Error("usage: understudy exec [--check case.json] [--strict] -- <command> [args...]");
  const spec = values.check ? JSON.parse(readFileSync(values.check, "utf8")) : undefined;
  const app = await startAnywhere([]);
  const ca = loadCa();
  const proxy = await startProxy(app.sims, { ca, strict: values.strict });
  console.error(`understudy: dashboard http://127.0.0.1:${app.hubPort}; ${Object.keys(HOSTS).join(", ")} go to the simulators`);
  const code = await new Promise<number>((ok) => {
    // Windows needs a shell for npm/npx (.cmd files); quote arguments with spaces for it.
    const shell = process.platform === "win32" && !/^node(\.exe)?$/i.test(command[0]);
    const args = shell ? command.slice(1).map((a) => (/\s/.test(a) ? `"${a}"` : a)) : command.slice(1);
    // Modal speaks gRPC, which the HTTPS proxy does not carry; its SDK takes the server from MODAL_SERVER_URL instead.
    const modalUrl = app.sims.get("modal") ? { MODAL_SERVER_URL: app.sims.get("modal")!.baseUrl, MODAL_TOKEN_ID: process.env.MODAL_TOKEN_ID ?? "ak-understudy", MODAL_TOKEN_SECRET: process.env.MODAL_TOKEN_SECRET ?? "as-understudy" } : {};
    const child = spawn(command[0], args, { stdio: "inherit", env: { ...process.env, ...proxyEnv(proxy.port, ca), ...modalUrl }, shell });
    child.on("exit", (c) => ok(c ?? 1));
    child.on("error", (e) => {
      console.error(`understudy: couldn't start ${command[0]}: ${e.message}`);
      ok(127);
    });
  });
  const summary = [...app.sims.values()].filter((s) => s.calls.length).map((s) => `${s.name} ${s.calls.length}`);
  console.error(`understudy: the command exited ${code}; calls: ${summary.join(", ") || "none"}`);
  let failed = 0;
  if (spec) {
    await Promise.all([...app.sims.values()].map((s) => s.settle()));
    const results = runChecks(app.sims, spec.checks ?? spec);
    for (const r of results) console.error(`${r.pass ? "pass" : "FAIL"}  ${r.id}  actual ${r.actual}, expected ${r.expected}${r.error ? `  (${r.error})` : ""}`);
    failed = results.filter((r) => !r.pass).length;
  }
  proxy.server.close();
  await app.close();
  process.exit(code !== 0 ? code : failed ? 1 : 0);
}

async function mcp(only: string[]) {
  const app = await startAnywhere(only);
  console.error(`understudy MCP: dashboard http://127.0.0.1:${app.hubPort}; ${[...app.sims.values()].map((s) => `${s.name} ${s.baseUrl}`).join(", ")}`);
  await serveStdio(app.sims, VERSION);
  await app.close();
  process.exit(0);
}

async function parity() {
  const { runParity, summarize } = await import("./parity.ts");
  const result = await runParity({ live: values.live });
  for (const p of result.probes) {
    console.log(`${p.kind.padEnd(4)}  ${p.vendor.padEnd(6)}  ${p.name.padEnd(22)}  ${p.error ? `skipped: ${p.error}` : `${p.passed}/${p.checks}`}`);
    for (const f of p.failures) console.log(`        ${f.path} ${f.problem}`);
  }
  for (const n of result.notes) console.log(`note: ${n}`);
  const summary = summarize(result.probes);
  for (const g of summary) console.log(`${g.key}: ${g.passed} of ${g.checks} checks (${g.percent}%)`);
  if (values.out) writeFileSync(values.out, `${JSON.stringify({ summary, ...result }, null, 1)}\n`);
}

async function main() {
  const [cmd = "run", ...rest] = positionals;
  if (values.help || cmd === "help") return void console.log(HELP);
  if (values.version) return void console.log(VERSION);
  if (cmd === "run") return run(rest);
  if (cmd === "check") return check(rest[0]);
  if (cmd === "mcp") return mcp(rest);
  if (cmd === "exec") return exec(rest);
  if (cmd === "record") return record(rest[0]);
  if (cmd === "replay") return replay(rest[0]);
  if (cmd === "parity") return parity();
  throw new Error(`unknown command "${cmd}"\n\n${HELP}`);
}

main().catch((e) => {
  console.error(`understudy: ${(e as Error).message}`);
  process.exit(2);
});
