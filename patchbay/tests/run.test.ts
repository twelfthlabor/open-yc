import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startPortal } from "../examples/portal.ts";
import { build } from "../src/core/build.ts";
import { readHar } from "../src/core/har.ts";
import { envName, parseTool, runTool } from "../src/core/run.ts";
import type { Tool } from "../src/core/types.ts";
import { SECRETS, buildFrom, har } from "./helpers.ts";

let site: Awaited<ReturnType<typeof startPortal>>;
beforeAll(async () => void (site = await startPortal()));
afterAll(() => site.close());

const orders = () => buildFrom("orders", site.base, { name: "orders", inputs: { query: "lamp", status: "Open" } }).tool;
const stock = () => buildFrom("stock", site.base, { name: "stock", inputs: { query: "lamp", in_stock: "false" }, effect: "read" }).tool;

describe("running against a live site", () => {
  it("signs in and returns new rows, not the recorded ones", async () => {
    const result = await runTool(orders(), { query: "rope", status: "Open" }, SECRETS);
    expect(result).toMatchObject({ ok: true, data: { tables: [{ name: "Orders", rows: [{ Order: "88145", Customer: "Crane & Sons" }, { Order: "88152" }] }] } });
  });
  it("sends a true or false as one, not as text", async () => {
    const result = await runTool(stock(), { query: "lamp", in_stock: true }, SECRETS);
    expect(result).toMatchObject({ ok: true, data: { count: 1, items: [{ sku: "HS-1042" }] } });
  });
  it("writes with a fresh form token each time, and escapes what it is given", async () => {
    const { tool } = buildFrom("note", site.base, { name: "note", inputs: { note: "Leave at the gate", order: "88145" } });
    for (const note of ["Ring twice & wait", "a=b&csrf=evil"]) expect(await runTool(tool, { order: "88120", note }, SECRETS)).toMatchObject({ ok: true });
    expect(site.portal.orders[0].notes).toEqual(["Ring twice & wait", "a=b&csrf=evil"]);
  });
  it("does not let an input reach another path", async () => {
    const { tool } = buildFrom("note", site.base, { name: "note", inputs: { note: "Leave at the gate", order: "88145" } });
    expect(await runTool(tool, { order: "../stock?x=", note: "x" }, SECRETS)).toMatchObject({ ok: false, kind: "site", message: expect.stringContaining("404") });
    for (const order of ["..", "."]) expect(await runTool(tool, { order, note: "x" }, SECRETS)).toMatchObject({ ok: false, kind: "input" });
  });
  it("works with a cookie in place of a password", async () => {
    const page = await fetch(`${site.base}/login`);
    const cookie = page.headers.getSetCookie()[0].split(";")[0];
    const csrf = /value="(\w+)"/.exec(await page.text())![1];
    await fetch(`${site.base}/login`, { method: "POST", headers: { cookie }, body: new URLSearchParams({ csrf, ...SECRETS }), redirect: "manual" });
    const { tool } = buildFrom("orders", site.base, { name: "orders", inputs: { query: "lamp" }, session: "cookie" });
    expect(tool.steps).toHaveLength(1);
    expect(await runTool(tool, { query: "rope" }, { cookie })).toMatchObject({ ok: true });
    expect(await runTool(tool, { query: "rope" }, { cookie: "sid=0" })).toMatchObject({ ok: false, kind: "signed_out" });
  });
});

describe("when something is wrong, it says so and returns no data", () => {
  it("reports a wrong password", async () => {
    expect(await runTool(orders(), { query: "a", status: "" }, { ...SECRETS, password: "nope" })).toMatchObject({ ok: false, kind: "signed_out" });
  });
  it("reports missing and unknown inputs, and missing secrets by variable name", async () => {
    expect(await runTool(orders(), { query: "a" }, SECRETS)).toMatchObject({ kind: "input", message: expect.stringContaining('"status"') });
    expect(await runTool(orders(), { query: "a", status: "", page: 2 }, SECRETS)).toMatchObject({ kind: "input", message: expect.stringContaining('"page"') });
    expect(await runTool(stock(), { query: "a", in_stock: "maybe" }, SECRETS)).toMatchObject({ kind: "input" });
    expect(await runTool(orders(), { query: "a", status: "" }, {})).toMatchObject({ kind: "secret", message: expect.stringContaining("PATCHBAY_ORDERS_USER") });
  });
  it("names the column or field that changed", async () => {
    site.portal.options.redesigned = true;
    try {
      expect(await runTool(orders(), { query: "rope", status: "" }, SECRETS)).toMatchObject({ ok: false, kind: "changed", changes: ['"Total" is missing from the table "Orders", which now has "Amount"'] });
      expect(await runTool(stock(), { query: "lamp", in_stock: false }, SECRETS)).toMatchObject({ ok: false, kind: "changed", changes: ["items[].name is missing"] });
    } finally {
      site.portal.options.redesigned = false;
    }
  });
  it("treats an empty result as a result", async () => {
    expect(await runTool(orders(), { query: "zzz", status: "" }, SECRETS)).toMatchObject({ ok: true, data: { tables: [{ rows: [] }] } });
    expect(await runTool(stock(), { query: "zzz", in_stock: false }, SECRETS)).toMatchObject({ ok: true, data: { count: 0, items: [] } });
  });
  it("reports a site that is down", async () => {
    const tool = orders();
    for (const step of tool.steps) step.origin = "http://127.0.0.1:1";
    expect(await runTool(tool, { query: "a", status: "" }, SECRETS)).toMatchObject({ ok: false, kind: "network" });
  });
});

describe("keeping secrets on the site they belong to", () => {
  const simple = build(readHar(har({ url: "https://a.com/x", headers: { authorization: "Bearer abcdef1234567890zz" }, json: { ok: true } })), { name: "t" }).tool;
  const fake = (...answers: ((url: string, init: RequestInit) => Response)[]) => {
    const calls: { url: string; headers: Record<string, string>; method: string }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string>, method: init.method! });
      return answers[Math.min(calls.length, answers.length) - 1](url, init);
    }) as typeof fetch;
    return { calls, fetchImpl };
  };
  const json = (headers: [string, string][] = []) => new Response('{"ok":true}', { headers });

  it("does not follow a redirect to another site or down to plain http", async () => {
    for (const location of ["https://evil.com/x", "http://a.com/x"]) {
      const { calls, fetchImpl } = fake(() => new Response(null, { status: 302, headers: { location } }));
      expect(await runTool(simple, {}, { authorization: "k" }, { fetchImpl })).toMatchObject({ ok: false, kind: "changed" });
      expect(calls).toHaveLength(1);
    }
  });
  it("drops the authorization header when a redirect changes host within the site", async () => {
    const { calls, fetchImpl } = fake(() => new Response(null, { status: 302, headers: { location: "https://files.a.com/x" } }), () => json());
    expect(await runTool(simple, {}, { authorization: "k" }, { fetchImpl })).toMatchObject({ ok: true });
    expect(calls.map((c) => c.headers.authorization)).toEqual(["Bearer k", undefined]);
  });
  it("sends a cookie only to the host or domain that set it", async () => {
    const tool: Tool = { ...simple, secrets: [], steps: [{ ...simple.steps[0], headers: {} }, { ...simple.steps[0], id: "s2", origin: "https://api.a.com", headers: {} }] };
    const { calls, fetchImpl } = fake(() => json([["set-cookie", "host=1; Path=/"], ["set-cookie", "wide=2; Domain=.a.com"], ["set-cookie", "bad=3; Domain=b.com"], ["set-cookie", "old=4; Domain=a.com; Max-Age=0"]]));
    await runTool(tool, {}, {}, { fetchImpl });
    expect(calls[1].headers.cookie).toBe("wide=2");
  });
  it("does not let a value add a header", async () => {
    const { calls, fetchImpl } = fake(() => json());
    await runTool(simple, {}, { authorization: "k\r\nx-admin: 1" }, { fetchImpl });
    expect(calls[0].headers.authorization).toBe("Bearer k x-admin: 1");
  });
  it("names each tool's variables separately", () => {
    expect(envName({ name: "find_stock" }, "password")).toBe("PATCHBAY_FIND_STOCK_PASSWORD");
  });
});

describe("tool files", () => {
  it("round-trips, and refuses files it cannot trust", () => {
    expect(parseTool(JSON.stringify(orders()))).toEqual(orders());
    expect(() => parseTool("{")).toThrow(/not valid JSON/);
    expect(() => parseTool("{}")).toThrow(/not a patchbay tool/);
    expect(() => parseTool(JSON.stringify({ ...orders(), effect: "none" }))).toThrow(/effect/);
    expect(() => parseTool(JSON.stringify({ ...orders(), steps: [{ ...orders().steps[0], origin: "file:///etc" }] }))).toThrow(/address/);
  });
});
