// A Model Context Protocol server over stdio (newline-delimited JSON-RPC). Every tool is a thin
// call into the same control plane the HTTP API uses, so agents and tests see one behavior.
import { createInterface } from "node:readline";
import type { Json, Sim } from "./core/sim.ts";
import { control, summary } from "./core/control.ts";

interface Tool {
  name: string;
  description: string;
  inputSchema: Json;
  run(args: Json, sims: Map<string, Sim>): Promise<Json>;
}

const simArg = { sim: { type: "string", description: "Simulator name: stripe, slack, github, resend, notion, airtable, anthropic, linear, posthog, s3, gmail, drive, jira, clerk, dropbox, paypal, lob, okta, shopify, quickbooks, kalshi, modal or word" } };
const obj = (properties: Json, required: string[] = []) => ({ type: "object", properties, required });

async function call(sims: Map<string, Sim>, args: Json, method: string, sub: string, body: Json = {}, query: Record<string, string> = {}) {
  const sim = sims.get(String(args.sim)) ?? (sub === "/check" ? sims.values().next().value : undefined);
  if (!sim) throw new Error(`no simulator "${args.sim}"; running: ${[...sims.keys()].join(", ")}`);
  const res = await control(sim, sims, method, sub, body, new URLSearchParams(query));
  if (res.status >= 400) throw new Error(res.body?.error ?? `control call failed (${res.status})`);
  return res.body;
}

export const TOOLS: Tool[] = [
  {
    name: "list_sims",
    description: "List the running simulators: base URL, how to point a client at it, scenario, simulated clock, record counts and snapshots.",
    inputSchema: obj({}),
    run: async (_a, sims) => [...sims.values()].map(summary),
  },
  {
    name: "reset",
    description: "Reset a simulator to a scenario (or its current one). Clears state, calls, events and the clock; the same scenario always produces the same ids.",
    inputSchema: obj({ ...simArg, scenario: { type: "string" } }, ["sim"]),
    run: (a, sims) => call(sims, a, "POST", "/reset", a.scenario ? { scenario: a.scenario } : {}),
  },
  {
    name: "seed",
    description: 'Insert raw records into state tables, e.g. {"customers": [{"id": "cus_1", "email": "a@example.com"}]}.',
    inputSchema: obj({ ...simArg, records: { type: "object" } }, ["sim", "records"]),
    run: (a, sims) => call(sims, a, "POST", "/seed", a.records),
  },
  {
    name: "inspect_state",
    description: "Read a simulator's state, optionally one table (customers, charges, messages, issues, ...).",
    inputSchema: obj({ ...simArg, table: { type: "string" } }, ["sim"]),
    run: (a, sims) => call(sims, a, "GET", "/state", {}, a.table ? { table: a.table } : {}),
  },
  {
    name: "list_calls",
    description: "List API calls the code under test made, with request bodies, statuses, responses and any injected fault.",
    inputSchema: obj({ ...simArg, since: { type: "number", description: "Only calls after this sequence number" }, limit: { type: "number" } }, ["sim"]),
    run: (a, sims) => call(sims, a, "GET", "/calls", {}, { since: String(a.since ?? 0), limit: String(a.limit ?? 50) }),
  },
  {
    name: "list_events",
    description: "List outbound events (Stripe webhooks, Slack events, GitHub deliveries) the simulator emitted, with delivery results.",
    inputSchema: obj({ ...simArg, since: { type: "number" } }, ["sim"]),
    run: (a, sims) => call(sims, a, "GET", "/events", {}, { since: String(a.since ?? 0) }),
  },
  {
    name: "snapshot",
    description: "Save the simulator's state, clock and counters. Returns a snapshot id for restore and diff_state.",
    inputSchema: obj({ ...simArg, label: { type: "string" } }, ["sim"]),
    run: (a, sims) => call(sims, a, "POST", "/snapshot", { label: a.label ?? "" }),
  },
  {
    name: "restore",
    description: "Roll a simulator back to a snapshot.",
    inputSchema: obj({ ...simArg, id: { type: "string" } }, ["sim", "id"]),
    run: (a, sims) => call(sims, a, "POST", "/restore", { id: a.id }),
  },
  {
    name: "diff_state",
    description: "Records created, changed and deleted per table since a snapshot.",
    inputSchema: obj({ ...simArg, since: { type: "string", description: "Snapshot id" } }, ["sim", "since"]),
    run: (a, sims) => call(sims, a, "GET", "/diff", {}, { since: a.since }),
  },
  {
    name: "draft_checks",
    description: "Draft checks that pin down what changed since a snapshot (table sizes, event counts, no 500s). Edit them, then save as a test case.",
    inputSchema: obj({ ...simArg, since: { type: "string" } }, ["sim", "since"]),
    run: (a, sims) => call(sims, a, "GET", "/draft", {}, { since: a.since }),
  },
  {
    name: "set_network",
    description: 'Replace the network profile. Keys are "METHOD /path-prefix"; values set delay_ms, jitter_ms and reject {rate | on_calls, status, retry_after}. Send {} to turn faults off.',
    inputSchema: obj({ ...simArg, profile: { type: "object" } }, ["sim", "profile"]),
    run: (a, sims) => call(sims, a, "POST", "/network", { profile: a.profile }),
  },
  {
    name: "replay",
    description: "Reset to a scenario, resend recorded calls (from list_calls), and report every response that differs. A faithful replay matches exactly, ids included.",
    inputSchema: obj({ ...simArg, calls: { type: "array", items: { type: "object" } }, scenario: { type: "string" } }, ["sim", "calls"]),
    run: (a, sims) => call(sims, a, "POST", "/replay", { calls: a.calls, scenario: a.scenario }),
  },
  {
    name: "set_faults",
    description: 'Faults beyond the network profile: {"revoke_credentials": true} fails every call as a revoked token, "duplicate_webhooks": 0.5 sends half of webhook deliveries twice, "page_cap": 2 shrinks every list page, "rate_limits": "real" enforces the vendor\'s documented rate limit. Send {} to turn them off.',
    inputSchema: obj({ ...simArg, faults: { type: "object" } }, ["sim", "faults"]),
    run: (a, sims) => call(sims, a, "POST", "/faults", a.faults),
  },
  {
    name: "advance_clock",
    description: "Move the simulated clock forward (90s, 15m, 48h, 30d). Time-based work runs, such as Stripe subscription renewals.",
    inputSchema: obj({ ...simArg, duration: { type: "string" } }, ["sim", "duration"]),
    run: (a, sims) => call(sims, a, "POST", "/clock", { advance: a.duration }),
  },
  {
    name: "check",
    description: 'Grade checks with no model. Each check: {id, sim, state|calls|events, where?, count|min|max}, e.g. {"id": "one_refund", "sim": "stripe", "state": "refunds", "count": 1}.',
    inputSchema: obj({ checks: { type: "array", items: { type: "object" } } }, ["checks"]),
    run: (a, sims) => call(sims, a, "POST", "/check", { checks: a.checks }),
  },
];

export async function handleMessage(msg: Json, sims: Map<string, Sim>, version: string): Promise<Json | undefined> {
  const reply = (result: Json) => ({ jsonrpc: "2.0", id: msg.id, result });
  const error = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return error(-32600, "Invalid Request");
  switch (msg.method) {
    case "initialize":
      return reply({ protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "understudy", version } });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return error(-32602, `unknown tool ${msg.params?.name}`);
      try {
        const out = await tool.run(msg.params?.arguments ?? {}, sims);
        return reply({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
      } catch (e) {
        return reply({ content: [{ type: "text", text: (e as Error).message }], isError: true });
      }
    }
    default:
      // Notifications (no id) get no answer.
      return msg.id === undefined ? undefined : error(-32601, `method not found: ${msg.method}`);
  }
}

/** Serve MCP on stdin/stdout. Messages run one at a time, in order. Resolves when stdin closes. */
export function serveStdio(sims: Map<string, Sim>, version: string): Promise<void> {
  const rl = createInterface({ input: process.stdin });
  let chain = Promise.resolve();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    chain = chain.then(async () => {
      let msg: Json;
      try {
        msg = JSON.parse(line);
      } catch {
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
        return;
      }
      const out = await handleMessage(msg, sims, version);
      if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
    });
  });
  return new Promise((done) => rl.on("close", () => chain.then(done)));
}
