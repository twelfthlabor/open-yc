// The Anthropic simulator, driven only through the official @anthropic-ai/sdk.
import Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { anthropic as vendor } from "../src/sims/anthropic.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let a: Anthropic;
const sim = () => env.sim("anthropic");
const MODEL = "claude-haiku-5-5";

const tools: Anthropic.Tool[] = [
  { name: "lookup_order", description: "Find an order", input_schema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] } },
  { name: "refund_order", description: "Refund an order", input_schema: { type: "object", properties: { order_id: { type: "string" }, amount_cents: { type: "number" } } } },
];

beforeAll(async () => {
  env = await boot([vendor], { anthropic: "support-agent" });
  a = new Anthropic({ apiKey: "sk-ant-test", baseURL: sim().baseUrl, maxRetries: 0 });
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("support-agent");
});

/** A minimal agent loop: call the model, run the tools it asks for, repeat until it stops. */
async function runAgent(prompt: string) {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
  const ran: string[] = [];
  for (let turn = 0; turn < 5; turn++) {
    const res = await a.messages.create({ model: MODEL, max_tokens: 512, tools, messages });
    messages.push({ role: "assistant", content: res.content });
    if (res.stop_reason !== "tool_use") return { final: res, ran };
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const blk of res.content) {
      if (blk.type !== "tool_use") continue;
      ran.push(`${blk.name}(${JSON.stringify(blk.input)})`);
      const output = blk.name === "lookup_order" ? "Order 1042: Gooseneck kettle, $65.00, card ending 4242" : "refunded 1200 cents";
      results.push({ type: "tool_result", tool_use_id: blk.id, content: output });
    }
    messages.push({ role: "user", content: results });
  }
  throw new Error("agent did not finish");
}

describe("messages", () => {
  it("drives a tool-use loop from scripts, deterministically", async () => {
    const { final, ran } = await runAgent("Please refund the kettle on order 1042");
    expect(ran).toEqual(['lookup_order({"order_id":"1042"})', 'refund_order({"order_id":"1042","amount_cents":1200})']);
    expect(final.content[0]).toMatchObject({ type: "text", text: "Done: $12.00 is on its way back to the card ending 4242." });
    expect(final.usage.input_tokens).toBeGreaterThan(0);
    expect(Object.keys((await ctl(sim(), "GET", "/state?table=messages")).body)).toHaveLength(3);
  });

  it("streams the same message the SDK reassembles", async () => {
    const s = a.messages.stream({ model: MODEL, max_tokens: 512, tools, messages: [{ role: "user", content: "I want a refund please" }] });
    const deltas: string[] = [];
    s.on("text", (t) => deltas.push(t));
    const msg = await s.finalMessage();
    expect(deltas.join("")).toBe("Let me look up that order.");
    expect(msg.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(msg.content[1]).toMatchObject({ name: "lookup_order", input: { order_id: "1042" } });
  });

  it("answers without a script, and respects max_tokens", async () => {
    await sim().reset("empty");
    const r = await a.messages.create({ model: MODEL, max_tokens: 64, messages: [{ role: "user", content: "hi" }] });
    expect((r.content[0] as Anthropic.TextBlock).text).toContain("no script matched");
    await ctl(sim(), "POST", "/seed", { scripts: [{ reply: { content: [{ type: "text", text: "x".repeat(400) }] } }] });
    const cut = await a.messages.create({ model: MODEL, max_tokens: 10, messages: [{ role: "user", content: "long" }] });
    expect(cut.stop_reason).toBe("max_tokens");
    expect((cut.content[0] as Anthropic.TextBlock).text).toHaveLength(40);
  });
});

describe("errors", () => {
  it("validates requests the way the API does", async () => {
    await expect(a.messages.create({ model: "claude-3-nope", max_tokens: 10, messages: [{ role: "user", content: "x" }] })).rejects.toBeInstanceOf(Anthropic.NotFoundError);
    await expect(a.messages.create({ model: MODEL, max_tokens: 10, messages: [{ role: "assistant", content: "x" }] })).rejects.toBeInstanceOf(Anthropic.BadRequestError);
    await expect(a.messages.create({ model: MODEL, max_tokens: 10, messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_missing", content: "x" }] }] })).rejects.toThrow(/tool_use_id/);
    await expect(new Anthropic({ apiKey: "nope", baseURL: sim().baseUrl, maxRetries: 0 }).models.list()).rejects.toBeInstanceOf(Anthropic.AuthenticationError);
  });

  it("returns scripted errors and injected overloads, which the SDK's retries can ride out", async () => {
    await sim().reset("empty");
    await ctl(sim(), "POST", "/seed", { scripts: [{ error: { status: 400, type: "invalid_request_error", message: "scripted refusal" } }] });
    await expect(a.messages.create({ model: MODEL, max_tokens: 10, messages: [{ role: "user", content: "x" }] })).rejects.toThrow(/scripted refusal/);
    await ctl(sim(), "POST", "/network", { profile: { "POST /v1/messages": { reject: { on_calls: [1], status: 529 } } } });
    const err = await a.messages.create({ model: MODEL, max_tokens: 10, messages: [{ role: "user", content: "x" }] }).catch((e) => e);
    expect(err.status).toBe(529);
    expect(err.error?.error?.type).toBe("overloaded_error");
    await ctl(sim(), "POST", "/network", { profile: { "POST /v1/messages": { reject: { on_calls: [1], status: 529 } } } });
    const retrying = new Anthropic({ apiKey: "sk-ant-test", baseURL: sim().baseUrl, maxRetries: 2 });
    expect((await retrying.messages.create({ model: MODEL, max_tokens: 10, messages: [{ role: "user", content: "x" }] })).type).toBe("message");
  });

  it("counts tokens and lists models", async () => {
    expect((await a.messages.countTokens({ model: MODEL, messages: [{ role: "user", content: "Hello there, how are you?" }] })).input_tokens).toBeGreaterThan(0);
    expect((await a.models.list()).data.map((m) => m.id)).toContain("claude-opus-5-5");
  });
});
