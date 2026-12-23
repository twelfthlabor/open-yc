// A plain HTTP API for the tools, for this computer only.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { toJsonSchema } from "../core/shape.ts";
import type { FailureKind, Json, Tool } from "../core/types.ts";
import { inputSchema, type Runner } from "./mcp.ts";

const MAX_BODY = 1024 * 1024;
const STATUS: Record<FailureKind, number> = { input: 400, secret: 500, signed_out: 502, refused: 502, changed: 502, site: 502, network: 504 };

function answerSchema(tool: Tool): Json {
  if (tool.answer.type === "json") return toJsonSchema(tool.answer.shape);
  if (tool.answer.type === "csv") return { type: "object", properties: { rows: { type: "array", items: { type: "object", additionalProperties: { type: "string" } } } } };
  if (tool.answer.type === "text") return { type: "object", properties: { title: { type: "string" }, text: { type: "array", items: { type: "string" } } } };
  const row = { type: "object", additionalProperties: { type: "string" } };
  return { type: "object", properties: { title: { type: "string" }, tables: { type: "array", items: { type: "object", properties: { name: { type: "string" }, rows: { type: "array", items: row }, details: row } } } } };
}

export function openapi(tools: Tool[]): object {
  const failure = { description: "The run failed", content: { "application/json": { schema: { type: "object", properties: { ok: { const: false }, kind: { enum: Object.keys(STATUS) }, message: { type: "string" }, changes: { type: "array", items: { type: "string" } } } } } } };
  return {
    openapi: "3.1.0",
    info: { title: "patchbay", version: "0.1.0" },
    paths: Object.fromEntries(tools.map((tool) => [`/tools/${tool.name}`, {
      post: {
        operationId: tool.name,
        summary: tool.description,
        "x-effect": tool.effect,
        requestBody: { required: true, content: { "application/json": { schema: inputSchema(tool.inputs) } } },
        responses: { 200: { description: "The site's answer", content: { "application/json": { schema: { type: "object", properties: { ok: { const: true }, data: answerSchema(tool) } } } } }, "4XX": failure, "5XX": failure },
      },
    }])),
  };
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createApi(tools: Tool[], run: Runner): Server {
  return createServer(async (req, res) => {
    const send = (status: number, body: object) => res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
    const refuse = (status: number, message: string) => send(status, { ok: false, kind: "input", message });
    // Any web page you have open can send requests here. These checks stop one from running your tools.
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(req.headers.host ?? "") || req.headers.origin) return refuse(403, "Only programs on this computer can use this.");
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && path === "/openapi.json") return send(200, openapi(tools));
    const tool = tools.find((t) => path === `/tools/${t.name}`);
    if (!tool) return refuse(404, `Try /openapi.json, or POST to ${tools.map((t) => `/tools/${t.name}`).join(", ")}.`);
    if (req.method !== "POST") return refuse(405, "Send a POST with the inputs as JSON.");
    try {
      const text = await readBody(req);
      if (text === null) return refuse(413, "That request is too large.");
      let inputs: unknown;
      try {
        inputs = JSON.parse(text || "{}");
      } catch {
        return refuse(400, "Send the inputs as JSON.");
      }
      if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return refuse(400, "Send the inputs as a JSON object.");
      const result = await run(tool, inputs as Record<string, unknown>);
      send(result.ok ? 200 : STATUS[result.kind], result);
    } catch (error) {
      console.error(error);
      if (!res.headersSent) send(500, { ok: false, kind: "site", message: "Something went wrong in patchbay." });
    }
  });
}
