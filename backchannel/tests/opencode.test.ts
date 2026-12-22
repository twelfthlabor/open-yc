import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/core/store.ts";
import type { AgentEvent } from "../src/core/types.ts";
import { OpenCodeReader } from "../src/server/opencode.ts";

// The tables and JSON shapes OpenCode 1.x writes to ~/.local/share/opencode/opencode.db.
const T0 = Date.parse("2026-12-20T10:00:00.000Z");
let dir: string;
let db: DatabaseSync;
let reader: OpenCodeReader;
let clock: number;

const session = (id: string, parent: string | null = null) =>
  db.prepare("insert into session values (?,?,?,?,?,?)").run(id, parent, "/home/dev/shop", `Title of ${id}`, clock, clock);
const put = (table: "message" | "part", id: string, keys: string[], data: object) => {
  clock += 10;
  const cols = table === "message" ? "id, session_id" : "id, message_id, session_id";
  db.prepare(`insert into ${table} (${cols}, time_created, time_updated, data) values (${keys.map(() => "?").join(",")},?,?,?,?)
    on conflict(id) do update set data=excluded.data, time_updated=excluded.time_updated`).run(id, ...keys, clock, clock, JSON.stringify(data));
};
const message = (id: string, sid: string, data: object) => put("message", id, [sid], data);
const part = (id: string, mid: string, sid: string, data: object) => put("part", id, [mid, sid], data);
const assistant = (over: object = {}) => ({
  role: "assistant", providerID: "github-copilot", modelID: "claude-opus-4.6", cost: 0,
  tokens: { input: 1000, output: 100, reasoning: 50, cache: { read: 2000, write: 0 } }, time: { created: T0 }, ...over,
});
const done = { time: { created: T0, completed: T0 + 60_000 } };

beforeEach(() => {
  clock = T0;
  dir = mkdtempSync(join(tmpdir(), "bc-oc-"));
  const file = join(dir, "opencode.db");
  db = new DatabaseSync(file);
  db.exec(`pragma journal_mode=wal;
    create table session (id text primary key, parent_id text, directory text, title text, time_created int, time_updated int);
    create table message (id text primary key, session_id text, time_created int, time_updated int, data text);
    create table part (id text primary key, message_id text, session_id text, time_created int, time_updated int, data text);`);
  reader = new OpenCodeReader(file, T0 - 1000);
});
afterEach(() => {
  reader.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const kinds = (evs: AgentEvent[]) => evs.map((e) => e.kind);

describe("OpenCode", () => {
  it("follows a turn as it is written, without repeating itself", () => {
    session("s1");
    message("m1", "s1", { role: "user", time: { created: T0 } });
    part("p1", "m1", "s1", { type: "text", text: "Fix the cart total" });
    part("p1b", "m1", "s1", { type: "text", text: "<file contents>", synthetic: true });
    message("m2", "s1", assistant());
    part("p2", "m2", "s1", { type: "text", text: "Looking at the ca" });
    const first = reader.poll();
    expect(kinds(first)).toEqual(["session", "prompt"]);
    expect(first[0]).toMatchObject({ agent: "opencode", cwd: "/home/dev/shop", title: "Title of s1" });
    expect(first[1]).toMatchObject({ text: "Fix the cart total" });
    expect(reader.poll()).toEqual([]);

    part("p2", "m2", "s1", { type: "text", text: "Looking at the cart." });
    part("p3", "m2", "s1", { type: "tool", tool: "bash", callID: "c1", state: { status: "running", input: { command: "npm test" } } });
    const second = reader.poll();
    expect(kinds(second)).toEqual(["text", "tool"]);
    expect(second[0]).toMatchObject({ text: "Looking at the cart.", final: false });
    expect(second[1]).toMatchObject({ name: "Bash", command: "npm test" });

    part("p3", "m2", "s1", { type: "tool", tool: "bash", callID: "c1", state: { status: "completed", input: { command: "npm test" }, output: "1 failed", metadata: { exit: 1 } } });
    message("m2", "s1", assistant({ ...done, finish: "tool-calls" }));
    message("m3", "s1", assistant({ ...done, finish: "stop" }));
    part("p4", "m3", "s1", { type: "text", text: "The total is fixed." });
    const third = reader.poll();
    expect(kinds(third)).toEqual(["tool_result", "usage", "session", "text", "usage", "turn_end"]);
    expect(third[0]).toMatchObject({ isError: true, excerpt: "1 failed" });
    expect(third[1]).toMatchObject({ key: "opencode:m2", provider: "anthropic", input: 1000, output: 150, cacheRead: 2000 });
    expect(third.at(-1)).toMatchObject({ text: "The total is fixed." });
    expect(reader.poll()).toEqual([]);
  });

  it("keeps subagents out of the chat but counts what they spend on the session that started them", () => {
    session("s1");
    session("child", "s1");
    session("grandchild", "child");
    message("m1", "grandchild", assistant({ ...done, finish: "stop" }));
    part("p1", "m1", "grandchild", { type: "text", text: "Sub answer" });
    const evs = reader.poll();
    expect(kinds(evs)).toEqual(["session", "usage"]);
    expect(evs.every((e) => e.sessionId === "s1")).toBe(true);
  });

  it("asks for the user when OpenCode does", () => {
    session("s1");
    message("m1", "s1", assistant());
    part("p1", "m1", "s1", { type: "tool", tool: "question", callID: "q", state: { status: "running", input: { questions: [{ question: "Which database?" }] } } });
    expect(reader.poll().find((e) => e.kind === "attention")).toMatchObject({ reason: "question", text: "Which database?" });
    message("m2", "s1", assistant({ ...done, error: { name: "APIError", data: { message: "Rate limited" } } }));
    expect(reader.poll().find((e) => e.kind === "attention")).toMatchObject({ reason: "waiting", text: "the model call failed: Rate limited" });
  });

  it("prices known models from the table and others at the cost OpenCode recorded", () => {
    session("s1");
    message("m1", "s1", assistant({ ...done, finish: "stop" })); // claude-opus-4.6 is claude-opus-4-6
    message("m2", "s1", assistant({ ...done, finish: "stop", modelID: "some-open-model", cost: 0.25 }));
    const store = new Store();
    for (const e of reader.poll()) store.ingest(e);
    expect(store.usageReport().totals).toMatchObject({ unpriced: 0 });
    expect(store.usageReport().totals.costUsd).toBeCloseTo((1000 * 5 + 150 * 25 + 2000 * 0.5) / 1e6 + 0.25, 9);
    expect(store.snapshot().sessions[0].costUsd).toBeGreaterThan(0.25);
    expect(() => store.reply("s1", "hi")).toThrow(/read only/); // there is no hook to deliver it
  });

  it("ignores old sessions, a missing database and one with an unknown layout", () => {
    session("s1");
    message("m1", "s1", { role: "user", time: { created: T0 } });
    part("p1", "m1", "s1", { type: "text", text: "Old" });
    const late = new OpenCodeReader(join(dir, "opencode.db"), clock + 1000);
    expect(late.poll()).toEqual([]);
    late.close();
    expect(new OpenCodeReader(join(dir, "nope.db"), 0).poll()).toEqual([]);
    const other = new DatabaseSync(join(dir, "other.db"));
    other.exec("create table t (x)");
    other.close();
    const odd = new OpenCodeReader(join(dir, "other.db"), 0);
    expect(odd.poll()).toEqual([]);
    odd.close();
  });
});
