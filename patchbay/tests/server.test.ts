import { Validator } from "@seriousme/openapi-schema-validator";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startPortal } from "../examples/portal.ts";
import { runTool } from "../src/core/run.ts";
import { createApi } from "../src/server/http.ts";
import { SECRETS, buildFrom, fixture } from "./helpers.ts";

const CLI = join(import.meta.dirname, "../src/cli.ts");
const env = { ...process.env, ...Object.fromEntries(["ORDERS", "NOTE"].flatMap((t) => [[`PATCHBAY_${t}_USER`, SECRETS.user], [`PATCHBAY_${t}_PASSWORD`, SECRETS.password]])) } as Record<string, string>;
let site: Awaited<ReturnType<typeof startPortal>>;
let dir: string;

const cli = (...args: string[]) => new Promise<{ code: number; out: string; err: string }>((done) => {
  execFile(process.execPath, [CLI, ...args], { cwd: dir, env }, (error, out, err) => done({ code: error ? Number(error.code) : 0, out, err }));
});

beforeAll(async () => {
  site = await startPortal();
  dir = mkdtempSync(join(tmpdir(), "patchbay-"));
  writeFileSync(join(dir, "orders.har"), fixture("orders", site.base));
  writeFileSync(join(dir, "note.har"), fixture("note", site.base));
  expect(await cli("build", "orders.har", "--name", "orders", "--input", "query=lamp", "--about", "Search orders")).toMatchObject({ code: 0, out: expect.stringContaining("PATCHBAY_ORDERS_PASSWORD") });
  expect(await cli("build", "note.har", "--name", "note", "--input", "note=Leave at the gate")).toMatchObject({ code: 0 });
});
afterAll(async () => {
  await site.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("command line", () => {
  it("lists a recording", async () => {
    expect((await cli("inspect", "orders.har")).out).toMatch(/3 {2}GET {3}200 {2}html {2}\/orders\?q=lamp/);
  });
  it("runs a tool, and will not change anything without --yes", async () => {
    const ran = await cli("run", "orders.tool.json", "query=rope");
    expect(JSON.parse(ran.out).tables[0].rows).toHaveLength(2);
    expect(await cli("run", "note.tool.json", "note=hi")).toMatchObject({ code: 2, err: expect.stringContaining("--yes") });
    expect(site.portal.orders.flatMap((o) => o.notes)).toEqual([]);
  });
  it("check passes, skips writes, and fails once the site has changed", async () => {
    expect(await cli("check", ".")).toMatchObject({ code: 0, out: expect.stringMatching(/skipped {2}note[\s\S]*ok {7}orders/) });
    site.portal.options.redesigned = true;
    const after = await cli("check", ".");
    site.portal.options.redesigned = false;
    expect(after).toMatchObject({ code: 1, out: expect.stringContaining('"Total" is missing') });
  });
  it("explains mistakes without a stack trace", async () => {
    for (const args of [["build"], ["build", "nope.har", "--name", "x"], ["run", "orders.har"], ["frob"], ["run", "--wat"]]) {
      const { code, err } = await cli(...args);
      expect(code).toBe(2);
      expect(err).not.toMatch(/ at .*:\d+/);
    }
  });
});

describe("MCP, with the official client", () => {
  it("lists and calls the tools", async () => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp", dir], env }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => [t.name, t.annotations?.readOnlyHint, t.annotations?.destructiveHint])).toEqual([["note", false, true], ["orders", true, false]]);
    const good = await client.callTool({ name: "orders", arguments: { query: "rope" } });
    expect(JSON.parse((good.content as { text: string }[])[0].text).tables[0].rows).toHaveLength(2);
    expect(await client.callTool({ name: "orders", arguments: {} })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('"query" is needed') }] });
    await expect(client.callTool({ name: "nope", arguments: {} })).rejects.toThrow(/no tool/);
    await client.close();
  });
});

describe("HTTP", () => {
  it("runs tools for programs on this computer and refuses web pages", async () => {
    const { tool } = buildFrom("orders", site.base, { name: "orders", inputs: { query: "lamp" } });
    const api = createApi([tool], (t, inputs) => runTool(t, inputs, SECRETS));
    await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    const post = (body: string, headers = {}) => fetch(`${base}/tools/orders`, { method: "POST", body, headers });
    expect(await (await post('{"query":"rope"}')).json()).toMatchObject({ ok: true });
    expect((await post("{}")).status).toBe(400);
    expect((await post("[1]")).status).toBe(400);
    expect((await post("nope")).status).toBe(400);
    expect((await post(`{"query":"${"a".repeat(2 ** 20)}"}`)).status).toBe(413);
    expect((await post('{"query":"rope"}', { origin: "https://evil.com" })).status).toBe(403);
    const rebound = await new Promise<number>((done) => request(`${base}/openapi.json`, { headers: { host: "evil.com" } }, (r) => done(r.statusCode!)).end());
    expect(rebound).toBe(403);
    expect((await fetch(`${base}/tools/nope`)).status).toBe(404);
    const spec = await (await fetch(`${base}/openapi.json`)).json();
    expect(await new Validator().validate(spec)).toEqual({ valid: true });
    expect(spec.paths["/tools/orders"].post.requestBody.content["application/json"].schema.required).toEqual(["query"]);
    api.closeAllConnections();
    await new Promise((done) => api.close(done));
  });
});
