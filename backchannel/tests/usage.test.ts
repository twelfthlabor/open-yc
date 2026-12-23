import { describe, expect, it } from "vitest";
import { costOf, priceFor } from "../src/core/pricing.ts";
import type { AgentEvent } from "../src/core/types.ts";
import { UsageLedger } from "../src/core/usage.ts";

const usage = (key: string, model: string, over: Partial<Extract<AgentEvent, { kind: "usage" }>> = {}): AgentEvent => ({
  kind: "usage",
  sessionId: "s1",
  ts: "2026-10-28T12:00:00.000Z",
  key,
  model,
  provider: model.startsWith("claude") ? "anthropic" : "openai",
  input: 1_000_000,
  output: 0,
  cacheRead: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  ...over,
});

describe("pricing", () => {
  it("matches dated and prefixed model ids to the table", () => {
    expect(priceFor("claude-sonnet-4-5-20250929")?.input).toBe(3);
    expect(priceFor("us.anthropic.claude-opus-4-1-v1:0")?.input).toBe(15);
    expect(priceFor("claude-haiku-5-5")).toMatchObject({ input: 0.1, output: 0.5, verified: true });
  });

  it("does not price a different model that shares a prefix", () => {
    expect(priceFor("gpt-5.9-terra")).toBeNull();
    expect(priceFor("claude-opus-4.6")).toEqual(priceFor("claude-opus-4-6"));
    expect(priceFor("gpt-5.4-mini")).toMatchObject({ input: 0.75, verified: true });
    const long = { input: 200_000, output: 100_000, cacheRead: 100_000, cacheWrite5m: 0, cacheWrite1h: 0 };
    expect(costOf("gpt-6.2-sol", long)).toBeCloseTo(2 * (0.4 + 0.01) + 1.5 * 1, 9); // over 272,000 prompt tokens
    expect(costOf("gpt-6.2-sol", { ...long, cacheRead: 0 })).toBeCloseTo(0.4 + 1, 9);
    expect(priceFor("claude-opus-5x")).toBeNull();
    // A newer version is another model, and must not take an older one's price.
    for (const id of ["claude-opus-5-9", "claude-opus-5-9-20270101", "claude-fable-6", "claude-sonnet-4-9"]) expect(priceFor(id)).toBeNull();
    expect(priceFor(undefined)).toBeNull();
  });

  it("prices cache writes at 1.25x (5 minutes) and 2x (1 hour) input, reads at the listed rate", () => {
    const t = { input: 0, output: 0, cacheRead: 1_000_000, cacheWrite5m: 1_000_000, cacheWrite1h: 1_000_000 };
    expect(costOf("claude-haiku-4-5", t)).toBeCloseTo(0.1 + 1.25 + 2, 10);
    // opus-5-5 lists its own cache read price
    expect(costOf("claude-opus-5-5", { ...t, cacheWrite5m: 0, cacheWrite1h: 0 })).toBeCloseTo(0.2, 10);
  });

  it("prices the current models as listed on 2026-12-22", () => {
    const each = (m: string) => [priceFor(m)!.input, priceFor(m)!.output, priceFor(m)!.cacheRead];
    expect(each("claude-opus-5-6")).toEqual([4, 20, 0.2]);
    expect(each("claude-fable-5-2")).toEqual([8, 40, 0.2]);
    expect(each("claude-sonnet-5-6")).toEqual([2, 10, 0.1]);
    expect(each("claude-sonnet-5-5")).toEqual([2, 10, 0.1]);
  });

  it("charges Haiku 5.5 five times as much once a prompt, cache included, passes 100,000 tokens", () => {
    const t = { input: 1_000, output: 1_000, cacheRead: 99_000, cacheWrite5m: 0, cacheWrite1h: 0 };
    const short = (1_000 * 0.1 + 1_000 * 0.5 + 99_000 * 0.01) / 1e6;
    expect(costOf("claude-haiku-5-5", t)).toBeCloseTo(short, 12);
    expect(costOf("claude-haiku-5-5", { ...t, input: 1_001 })).toBeCloseTo((1_001 * 0.5 + 1_000 * 2.5 + 99_000 * 0.05) / 1e6, 12);
  });

  it("charges double for fast mode", () => {
    const t = { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
    expect(costOf("claude-opus-5-6", { ...t, fast: true })).toBeCloseTo(48, 10);
  });
});

describe("usage ledger", () => {
  it("counts a repeated record once", () => {
    const l = new UsageLedger();
    l.add(usage("claude:m1", "claude-haiku-5-5"));
    l.add(usage("claude:m1", "claude-haiku-5-5"));
    const r = l.report();
    expect(r.totals.input).toBe(1_000_000);
    expect(r.totals.costUsd).toBeCloseTo(0.5, 10); // a million-token prompt pays the long-prompt price
  });

  it("reports unpriced models as unpriced tokens, not as free", () => {
    const l = new UsageLedger();
    l.add(usage("a", "gpt-5.9-terra", { input: 500 }));
    l.add(usage("b", "claude-haiku-5-5"));
    const r = l.report();
    expect(r.totals.unpriced).toBe(500);
    expect(r.byModel.find((m) => m.key === "gpt-5.9-terra")).toMatchObject({ costUsd: 0, unpriced: 500 });
    expect(l.sessionTotals("s1").costUsd).toBeCloseTo(0.5, 10); // a million-token prompt pays the long-prompt price
  });

  it("gives null session cost when nothing in the session has a price", () => {
    const l = new UsageLedger();
    l.add(usage("a", "mystery-model", { sessionId: "s2" }));
    expect(l.sessionTotals("s2")).toEqual({ tokens: 1_000_000, costUsd: null });
  });

  it("groups by provider, model, session and day, and filters by since", () => {
    const l = new UsageLedger();
    l.add(usage("a", "claude-haiku-5-5", { ts: "2026-10-27T10:00:00.000Z" }));
    l.add(usage("b", "gpt-5-codex", { sessionId: "s2", ts: "2026-10-28T10:00:00.000Z" }));
    const r = l.report({ sessionLabel: (id) => `agent ${id}` });
    expect(r.byProvider.map((p) => p.key).sort()).toEqual(["anthropic", "openai"]);
    expect(r.byDay.map((d) => d.key)).toEqual(["2026-10-27", "2026-10-28"]);
    expect(r.bySession.map((s) => s.label).sort()).toEqual(["agent s1", "agent s2"]);
    expect(l.report({ since: "2026-10-28T00:00:00.000Z" }).byDay.map((d) => d.key)).toEqual(["2026-10-28"]);
    expect(l.unverifiedModels()).toEqual(["gpt-5-codex"]);
  });

  it("estimates MCP and skill context from call input and result size", () => {
    const l = new UsageLedger();
    l.add({ kind: "tool", sessionId: "s1", ts: "2026-10-28T12:00:00.000Z", id: "t1", name: "mcp__github__get_issue", summary: "", files: [], mcpServer: "github", inputChars: 40 });
    l.add({ kind: "tool_result", sessionId: "s1", ts: "2026-10-28T12:00:01.000Z", id: "t1", isError: false, excerpt: "", chars: 4000 });
    l.add({ kind: "tool", sessionId: "s1", ts: "2026-10-28T12:00:02.000Z", id: "t2", name: "Skill", summary: "", files: [], skill: "pdf", inputChars: 20 });
    // a result for a non-MCP tool is not attributed
    l.add({ kind: "tool_result", sessionId: "s1", ts: "2026-10-28T12:00:03.000Z", id: "other", isError: false, excerpt: "", chars: 999 });
    const r = l.report();
    expect(r.byMcp).toEqual([expect.objectContaining({ key: "github", total: 1010, calls: 1, estimated: true })]);
    expect(r.bySkill).toEqual([expect.objectContaining({ key: "pdf", total: 5, calls: 1 })]);
  });
});
