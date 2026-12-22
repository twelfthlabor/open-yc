// OpenCode sessions. OpenCode keeps them in one SQLite file, ~/.local/share/opencode/opencode.db:
// `session`, `message` and `part` rows, the last two with a JSON `data` column. A row is rewritten as
// the agent works, so the reader (src/server/opencode.ts) hands over a whole message whenever
// anything in it changed, and `seen` keeps each event from being sent twice.
import { providerOf } from "./pricing.ts";
import { describeTool, firstLine } from "./tools.ts";
import type { AgentEvent } from "./types.ts";

type Rec = Record<string, any>;

export interface OpenCodeState {
  seen: Set<string>;
  models: Map<string, string>; // session -> last model announced
}

export function newOpenCodeState(): OpenCodeState {
  return { seen: new Set(), models: new Map() };
}

export interface OpenCodeMessage {
  id: string;
  sessionId: string; // the session the user started, also for a subagent's messages
  subagent: boolean;
  data: Rec;
  parts: Array<{ id: string; created: number; data: Rec }>;
}

// OpenCode's tool names, as the names describeTool and the post builder know.
const TOOLS: Record<string, string> = {
  bash: "Bash", read: "Read", write: "Write", edit: "Edit", grep: "Grep", glob: "Glob", webfetch: "WebFetch",
  websearch: "WebSearch", task: "Task", skill: "Skill", todowrite: "TodoWrite",
};

export function parseOpenCode(m: OpenCodeMessage, state: OpenCodeState): AgentEvent[] {
  const out: AgentEvent[] = [];
  const { data, sessionId, parts } = m;
  const once = (key: string, ev: AgentEvent) => {
    if (state.seen.has(key)) return;
    state.seen.add(key);
    out.push(ev);
  };
  const iso = (ms: unknown, fallback: number) => new Date(Number(ms) || fallback).toISOString();
  const created = Number(data.time?.created) || 0;
  const texts = parts.filter((p) => p.data.type === "text" && !p.data.synthetic && !p.data.ignored && String(p.data.text ?? "").trim());

  if (data.role === "user") {
    const text = texts.map((p) => p.data.text).join("\n");
    if (!m.subagent && text && !text.trimStart().startsWith("<")) once(`prompt:${m.id}`, { kind: "prompt", sessionId, ts: iso(created, 0), text });
    return out;
  }
  if (data.role !== "assistant") return out;

  const completed = data.time?.completed != null;
  const endTs = iso(data.time?.completed, created);
  const usage = () => {
    const t = data.tokens ?? {};
    const n = (v: unknown) => Math.max(0, Number(v) || 0);
    const u = { input: n(t.input), output: n(t.output) + n(t.reasoning), cacheRead: n(t.cache?.read), cacheWrite5m: n(t.cache?.write), cacheWrite1h: 0 };
    if (!completed || !(u.input + u.output + u.cacheRead + u.cacheWrite5m)) return;
    const model = String(data.modelID ?? "unknown");
    once(`usage:${m.id}`, { kind: "usage", sessionId, ts: endTs, key: `opencode:${m.id}`, model, provider: providerOf(model), ...u, ...(data.cost > 0 && { recordedUsd: Number(data.cost) }) });
  };
  // Subagents stay out of the chat, but what they spend belongs to the session that started them.
  // A `summary` message is OpenCode compacting its own context.
  if (m.subagent || data.summary) {
    usage();
    return out;
  }

  const ended = completed && !data.error && data.finish != null && data.finish !== "tool-calls" && data.finish !== "unknown";
  // Text streams in. It is whole once a tool call follows it or the message is complete.
  const textReady = completed || parts.some((p) => p.data.type === "tool");
  for (const p of parts) {
    const d = p.data;
    if (textReady && texts.includes(p)) once(`text:${p.id}`, { kind: "text", sessionId, ts: iso(p.created, created), text: String(d.text), final: ended });
    if (d.type !== "tool") continue;
    const s: Rec = d.state ?? {};
    if (s.status === "pending") continue;
    const id = String(d.callID ?? p.id);
    const input: Rec = { ...s.input, file_path: s.input?.filePath, patch: s.input?.patchText ?? s.input?.patch };
    const inputChars = JSON.stringify(s.input ?? {}).length;
    once(`tool:${id}`, { kind: "tool", sessionId, ts: iso(s.time?.start ?? p.created, created), id, ...describeTool(TOOLS[d.tool] ?? String(d.tool ?? "tool"), input), inputChars });
    if (d.tool === "question" && s.status === "running") {
      const q = Array.isArray(s.input?.questions) ? s.input.questions.map((x: Rec) => x?.question).filter(Boolean).join(" / ") : "";
      once(`ask:${id}`, { kind: "attention", sessionId, ts: iso(s.time?.start ?? p.created, created), reason: "question", text: q || "has a question for you" });
    }
    if (s.status !== "completed" && s.status !== "error") continue;
    const text = String((s.status === "error" ? s.error : s.output) ?? "");
    const isError = s.status === "error" || (d.tool === "bash" && Number(s.metadata?.exit ?? 0) !== 0);
    once(`result:${id}`, { kind: "tool_result", sessionId, ts: iso(s.time?.end ?? p.created, created), id, isError, excerpt: firstLine(text, 200), chars: text.length, sample: text.slice(0, 4000) });
  }
  usage();
  const model = String(data.modelID ?? "");
  if (completed && model && state.models.get(sessionId) !== model) {
    state.models.set(sessionId, model);
    out.push({ kind: "session", sessionId, agent: "opencode", ts: endTs, model });
  }
  if (data.error && completed) {
    if (data.error.name === "MessageAbortedError") once(`end:${m.id}`, { kind: "turn_end", sessionId, ts: endTs, text: "Stopped by the user." });
    else once(`end:${m.id}`, { kind: "attention", sessionId, ts: endTs, reason: "waiting", text: `the model call failed: ${firstLine(String(data.error.data?.message ?? data.error.name ?? ""), 160)}` });
  } else if (ended) {
    once(`end:${m.id}`, { kind: "turn_end", sessionId, ts: endTs, text: texts.map((p) => p.data.text).join("\n") || undefined });
  }
  return out;
}
