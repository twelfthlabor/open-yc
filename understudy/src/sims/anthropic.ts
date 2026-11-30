// A local stand-in for the Anthropic Messages API that calls no model. Replies come from scripts
// you seed, so an agent's tool-use loop, retries and error handling can be tested
// deterministically and for free. Point the official SDK at it with
// new Anthropic({ apiKey: "sk-ant-x", baseURL: "<base>" }).
//
// Scripts (table "scripts", seeded through /_understudy/seed or a scenario):
//   { match?: "substring of the last user turn", reply?: { content: [...], stop_reason? },
//     error?: { status, type, message }, repeat?: true }
// The first unused script whose match fits answers the request. Without one, the reply is a short
// text naming what the request contained.
import { createHash } from "node:crypto";
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

type C = { req: Req; sim: Sim; b: Json };
type Reply = { content: Json[]; stop_reason: string };

const MODELS: Record<string, { display_name: string; context: number }> = {
  "claude-fable-5-2": { display_name: "Claude Fable 5.2", context: 1_000_000 },
  "claude-opus-5-5": { display_name: "Claude Opus 5.5", context: 1_000_000 },
  "claude-sonnet-5-5": { display_name: "Claude Sonnet 5.5", context: 1_000_000 },
  "claude-haiku-5-5": { display_name: "Claude Haiku 5.5", context: 200_000 },
};

const reqId = (sim: Sim) => `req_${createHash("sha1").update(`${sim.seed}:req:${sim.next("req")}`).digest("hex").slice(0, 24)}`;

function fail(sim: Sim, status: number, type: string, message: string): Res {
  const id = reqId(sim);
  return { status, body: { type: "error", error: { type, message }, request_id: id }, headers: { "request-id": id } };
}

const invalid = (sim: Sim, message: string) => fail(sim, 400, "invalid_request_error", message);

/** A rough token count: about four characters a token. */
const tokens = (v: Json) => Math.max(1, Math.ceil((typeof v === "string" ? v : JSON.stringify(v ?? "")).length / 4));
const inputTokens = (b: Json) => tokens(b.system ?? "") + tokens(b.messages) + tokens(b.tools ?? "");

function textOf(content: Json): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((blk: Json) => (blk.type === "text" ? blk.text : blk.type === "tool_result" ? textOf(blk.content) : "")).join("\n");
}

/** Validate the request the way the API does, before any reply is chosen. */
function validate(c: C): Res | undefined {
  const b = c.b;
  if (!b.model) return invalid(c.sim, "model: Field required");
  if (!MODELS[b.model]) return fail(c.sim, 404, "not_found_error", `model: ${b.model}`);
  if (b.max_tokens === undefined) return invalid(c.sim, "max_tokens: Field required");
  if (!Number.isInteger(b.max_tokens) || b.max_tokens < 1) return invalid(c.sim, "max_tokens: Input should be greater than or equal to 1");
  if (!Array.isArray(b.messages) || !b.messages.length) return invalid(c.sim, "messages: at least one message is required");
  if (b.messages[0].role !== "user") return invalid(c.sim, 'messages: first message must use the "user" role');
  const toolUses = new Set<string>();
  for (const [i, m] of b.messages.entries()) {
    if (m.role !== "user" && m.role !== "assistant") return invalid(c.sim, `messages.${i}.role: Input should be 'user' or 'assistant'`);
    if (i > 0 && b.messages[i - 1].role === m.role) return invalid(c.sim, 'messages: roles must alternate between "user" and "assistant"');
    if (typeof m.content !== "string" && !Array.isArray(m.content)) return invalid(c.sim, `messages.${i}.content: Input should be a valid string or list`);
    for (const [j, blk] of (Array.isArray(m.content) ? m.content : []).entries()) {
      if (blk.type === "tool_use") toolUses.add(blk.id);
      if (blk.type === "tool_result" && !toolUses.has(blk.tool_use_id)) {
        return invalid(c.sim, `messages.${i}.content.${j}: unexpected \`tool_use_id\` found in \`tool_result\` blocks: ${blk.tool_use_id}. Each \`tool_result\` block must have a corresponding \`tool_use\` block in the previous message.`);
      }
    }
  }
  if (b.tools !== undefined) {
    if (!Array.isArray(b.tools)) return invalid(c.sim, "tools: Input should be a valid list");
    for (const [i, t] of b.tools.entries()) {
      if (!t?.name || !/^[a-zA-Z0-9_-]{1,128}$/.test(t.name)) return invalid(c.sim, `tools.${i}.name: String should match pattern '^[a-zA-Z0-9_-]{1,128}$'`);
      if (!t.type && !t.input_schema) return invalid(c.sim, `tools.${i}.input_schema: Field required`);
    }
  }
  const input = inputTokens(b);
  if (input > MODELS[b.model].context) return invalid(c.sim, `prompt is too long: ${input} tokens > ${MODELS[b.model].context} maximum`);
  return undefined;
}

/** The first unused matching script, or a plain acknowledgement. */
function reply(c: C): Reply | Res {
  const last = textOf(c.b.messages.at(-1).content);
  const script = Object.values(c.sim.table("scripts")).find((s) => !s.used && (!s.match || last.includes(s.match)));
  if (!script) {
    const tools = (c.b.tools ?? []).length;
    return { content: [{ type: "text", text: `understudy: no script matched. Received ${c.b.messages.length} message(s)${tools ? ` and ${tools} tool(s)` : ""}.` }], stop_reason: "end_turn" };
  }
  if (!script.repeat) script.used = true;
  if (script.error) return fail(c.sim, script.error.status ?? 500, script.error.type ?? "api_error", script.error.message ?? "Scripted error.");
  const offered = new Set((c.b.tools ?? []).map((t: Json) => t.name));
  const content = (script.reply?.content ?? [{ type: "text", text: "" }]).map((blk: Json) =>
    blk.type === "tool_use" ? { type: "tool_use", id: blk.id ?? c.sim.id("toolu", 24), name: blk.name, input: blk.input ?? {} } : blk.type === "text" ? { ...blk, citations: null } : blk,
  );
  const stray = content.find((blk: Json) => blk.type === "tool_use" && !offered.has(blk.name));
  if (stray) return invalid(c.sim, `understudy: the script calls tool "${stray.name}", which the request didn't offer.`);
  return { content, stop_reason: script.reply?.stop_reason ?? (content.some((blk: Json) => blk.type === "tool_use") ? "tool_use" : "end_turn") };
}

function message(c: C, r: Reply) {
  let content = r.content;
  let stop = r.stop_reason;
  const out = tokens(content);
  // Respect max_tokens: cut the text and say so, as the API does.
  if (out > c.b.max_tokens) {
    let budget = c.b.max_tokens * 4;
    content = content
      .filter((blk) => blk.type === "text")
      .map((blk) => {
        const text = blk.text.slice(0, Math.max(0, budget));
        budget -= text.length;
        return { ...blk, text };
      });
    stop = "max_tokens";
  }
  const msg = {
    id: c.sim.id("msg", 24),
    type: "message",
    role: "assistant",
    model: c.b.model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: inputTokens(c.b), output_tokens: Math.min(out, c.b.max_tokens), cache_creation_input_tokens: 0, cache_read_input_tokens: 0, service_tier: "standard" },
  };
  c.sim.put("messages", { ...msg, request: { model: c.b.model, system: c.b.system, messages: c.b.messages, tools: (c.b.tools ?? []).map((t: Json) => t.name) } });
  c.sim.emit("message.created", { id: msg.id, model: msg.model, stop_reason: msg.stop_reason, usage: msg.usage });
  return msg;
}

/** The same message as a server-sent event stream. */
function stream(msg: Json): string {
  const ev = (event: string, data: Json) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
  let s = ev("message_start", { message: { ...msg, content: [], stop_reason: null, usage: { ...msg.usage, output_tokens: 1 } } });
  msg.content.forEach((blk: Json, index: number) => {
    if (blk.type === "text") {
      s += ev("content_block_start", { index, content_block: { type: "text", text: "", citations: null } });
      for (const piece of blk.text.match(/[\s\S]{1,24}/g) ?? []) s += ev("content_block_delta", { index, delta: { type: "text_delta", text: piece } });
    } else if (blk.type === "tool_use") {
      s += ev("content_block_start", { index, content_block: { type: "tool_use", id: blk.id, name: blk.name, input: {} } });
      s += ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(blk.input) } });
    } else s += ev("content_block_start", { index, content_block: blk });
    s += ev("content_block_stop", { index });
  });
  s += ev("message_delta", { delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: { output_tokens: msg.usage.output_tokens } });
  return s + ev("message_stop", {});
}

const modelOut = (id: string) => ({ type: "model", id, display_name: MODELS[id].display_name, created_at: "2026-01-01T00:00:00Z" });

const routes: Route<C>[] = [
  [
    "POST",
    "/v1/messages",
    (c) => {
      const bad = validate(c);
      if (bad) return bad;
      const r = reply(c);
      if ("status" in r) return r;
      const msg = message(c, r);
      const headers = { "request-id": reqId(c.sim) };
      return c.b.stream === true ? { status: 200, body: stream(msg), headers: { ...headers, "content-type": "text/event-stream; charset=utf-8" } } : { status: 200, body: msg, headers };
    },
  ],
  [
    "POST",
    "/v1/messages/count_tokens",
    (c) => {
      if (!c.b.model) return invalid(c.sim, "model: Field required");
      if (!MODELS[c.b.model]) return fail(c.sim, 404, "not_found_error", `model: ${c.b.model}`);
      if (!Array.isArray(c.b.messages) || !c.b.messages.length) return invalid(c.sim, "messages: at least one message is required");
      return { status: 200, body: { input_tokens: inputTokens(c.b) } };
    },
  ],
  ["GET", "/v1/models", () => ({ status: 200, body: { data: Object.keys(MODELS).map(modelOut), has_more: false, first_id: "claude-fable-5-2", last_id: "claude-haiku-5-5" } })],
  ["GET", "/v1/models/:id", (c, p) => (MODELS[p.id] ? { status: 200, body: modelOut(p.id) } : fail(c.sim, 404, "not_found_error", `model: ${p.id}`))],
];

export const anthropic: Vendor = {
  name: "anthropic",
  title: "Anthropic",
  defaultPort: 4017,
  connect: (url) => `new Anthropic({ apiKey: "sk-ant-understudy", baseURL: "${url}" })`,
  parseBody(raw) {
    return raw ? JSON.parse(raw) : {};
  },
  async handle(req, sim) {
    const key = String(req.headers["x-api-key"] ?? String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    if (!key) return fail(sim, 401, "authentication_error", "x-api-key header is required");
    if (!key.startsWith("sk-ant-")) return fail(sim, 401, "authentication_error", "invalid x-api-key");
    if (!req.headers["anthropic-version"]) return invalid(sim, "anthropic-version: header is required");
    return (await dispatch(routes, req.method, req.path, { req, sim, b: req.body ?? {} })) ?? fail(sim, 404, "not_found_error", "Not Found");
  },
  pageParam: { name: "limit", default: 20 },
  rateLimit: { requests: 50, perMs: 60_000, status: 429, note: "50 requests per minute, the API's lowest tier" },
  rejected(status, sim) {
    if (status === 401) return fail(sim, 401, "authentication_error", "invalid x-api-key");
    if (status === 429) return fail(sim, 429, "rate_limit_error", "Number of requests has exceeded your per-minute rate limit.");
    if (status === 529) return fail(sim, 529, "overloaded_error", "Overloaded");
    return fail(sim, status, status >= 500 ? "api_error" : "invalid_request_error", "Internal server error");
  },
  scenarios: {
    empty: { description: "No scripts: every reply is a short acknowledgement that names what the request contained.", load() {} },
    "support-agent": {
      description: "Scripts for a refund agent: look up the order with a tool, refund it with another, then confirm in text.",
      load(sim) {
        const put = (s: Json) => sim.put("scripts", { id: sim.id("scr", 12), ...s });
        put({ match: "refund", reply: { content: [{ type: "text", text: "Let me look up that order." }, { type: "tool_use", name: "lookup_order", input: { order_id: "1042" } }] } });
        put({ match: "Gooseneck kettle", reply: { content: [{ type: "tool_use", name: "refund_order", input: { order_id: "1042", amount_cents: 1200 } }] } });
        put({ match: "refunded", reply: { content: [{ type: "text", text: "Done: $12.00 is on its way back to the card ending 4242." }] } });
      },
    },
  },
};
