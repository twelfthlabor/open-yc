// An MCP server over standard input and output, so an agent can call the tools.
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { Input, Json, Result, Tool } from "../core/types.ts";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export type Runner = (tool: Tool, inputs: Record<string, unknown>) => Promise<Result>;

export function inputSchema(inputs: Input[]): { type: "object"; properties: Record<string, Json>; required: string[]; additionalProperties: false } {
  return {
    type: "object",
    properties: Object.fromEntries(inputs.map((i) => [i.name, { type: i.type, examples: [i.example] }])),
    required: inputs.map((i) => i.name),
    additionalProperties: false,
  };
}

interface Message {
  id?: string | number;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string };
}

/** The reply to one message, or null for a notification. */
export async function handle(message: Message, tools: Tool[], run: Runner): Promise<object | null> {
  const { id, method, params } = message;
  if (id === undefined || method === undefined) return null;
  const reply = (result: object) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, text: string) => ({ jsonrpc: "2.0", id, error: { code, message: text } });
  if (method === "initialize") {
    const version = VERSIONS.includes(params?.protocolVersion ?? "") ? params!.protocolVersion : VERSIONS[0];
    return reply({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: "patchbay", version: "0.1.0" } });
  }
  if (method === "ping") return reply({});
  if (method === "tools/list") {
    return reply({
      tools: tools.map((t) => ({
        name: t.name,
        description: t.effect === "write" ? `${t.description} (Changes things on the site.)` : t.description,
        inputSchema: inputSchema(t.inputs),
        annotations: { readOnlyHint: t.effect === "read", destructiveHint: t.effect === "write", idempotentHint: t.effect === "read", openWorldHint: true },
      })),
    });
  }
  if (method === "tools/call") {
    const tool = tools.find((t) => t.name === params?.name);
    if (!tool) return fail(-32602, `There is no tool called "${params?.name}".`);
    const result = await run(tool, params?.arguments ?? {});
    return reply(result.ok ? { content: [{ type: "text", text: JSON.stringify(result.data) }] } : { content: [{ type: "text", text: `${result.kind}: ${result.message}` }], isError: true });
  }
  return fail(-32601, `Unknown method ${method}.`);
}

export async function serveMcp(tools: Tool[], run: Runner, input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
  const running = new Set<Promise<void>>();
  const answer = async (line: string) => {
    let reply: object | null;
    try {
      const message = JSON.parse(line) as Message;
      try {
        reply = await handle(message, tools, run);
      } catch (error) {
        reply = { jsonrpc: "2.0", id: message.id ?? null, error: { code: -32603, message: (error as Error).message } };
      }
    } catch {
      reply = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "That is not JSON." } };
    }
    if (reply) output.write(`${JSON.stringify(reply)}\n`);
  };
  for await (const line of createInterface({ input })) {
    if (!line.trim()) continue;
    const job: Promise<void> = answer(line).finally(() => running.delete(job));
    running.add(job);
  }
  await Promise.all(running);
}
