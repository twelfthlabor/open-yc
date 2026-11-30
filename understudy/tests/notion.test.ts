// The Notion simulator, driven only through the official @notionhq/client SDK.
import { createServer } from "node:http";
import { APIErrorCode, Client, collectPaginatedAPI, isFullPage } from "@notionhq/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hmacHex } from "../src/core/sim.ts";
import { notion as vendor, NOTION_VERIFICATION_TOKEN } from "../src/sims/notion.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let n: Client;
const sim = () => env.sim("notion");
const ds = () => Object.keys(sim().state.data_sources)[0];
const wiki = () => (Object.values(sim().state.pages) as { id: string; parent: { type: string } }[]).find((p) => p.parent.type === "workspace")!.id;
const title = (t: string) => [{ type: "text" as const, text: { content: t } }];
const client = (auth: string) => new Client({ auth, baseUrl: sim().baseUrl, retry: false });

beforeAll(async () => {
  env = await boot([vendor], { notion: "tracker" });
  n = client("ntn_test");
});
afterAll(() => env.close());
beforeEach(async () => {
  sim().forwards = [];
  await sim().reset("tracker");
});

async function code(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as { code: string; status: number; message: string };
  return { code: e.code, status: e.status, message: e.message };
}

describe("users and search", () => {
  it("knows the bot and finds pages and data sources", async () => {
    expect((await n.users.me({})).type).toBe("bot");
    expect((await n.users.list({})).results).toHaveLength(3);
    expect((await n.search({ query: "wiki" })).results.map((r) => r.object)).toEqual(["page"]);
    expect((await n.search({ filter: { property: "object", value: "data_source" } })).results).toHaveLength(1);
    expect(await code(client("bad").users.me({}))).toMatchObject({ code: APIErrorCode.Unauthorized, status: 401 });
  });
});

describe("data sources and pages", () => {
  it("queries with filters, sorts and pagination", async () => {
    const p0 = await n.dataSources.query({ data_source_id: ds(), filter: { and: [{ property: "Priority", select: { equals: "P0" } }, { property: "Fixed", checkbox: { equals: false } }] }, sorts: [{ property: "Points", direction: "descending" }] });
    expect(p0.results.filter(isFullPage).map((p) => (p.properties.Name as unknown as { title: { plain_text: string }[] }).title[0].plain_text)).toEqual(["Webhook retries double-charge", "CSV export times out over 50 MB"]);
    const open = await n.dataSources.query({ data_source_id: ds(), filter: { or: [{ property: "Status", status: { equals: "Not started" } }, { property: "Status", status: { equals: "In progress" } }] } });
    expect(open.results).toHaveLength(3);
    expect((await n.dataSources.query({ data_source_id: ds(), page_size: 2 })).has_more).toBe(true);
    expect(await collectPaginatedAPI(n.dataSources.query, { data_source_id: ds(), page_size: 1 })).toHaveLength(4);
    expect(await code(n.dataSources.query({ data_source_id: ds(), filter: { property: "Nope", checkbox: { equals: true } } }))).toMatchObject({ code: APIErrorCode.ValidationError });
  });

  it("creates pages that match the schema and rejects ones that don't", async () => {
    const page = await n.pages.create({ parent: { data_source_id: ds() }, properties: { Name: { title: title("Login loop on Safari") }, Priority: { select: { name: "P1" } }, Points: { number: 3 } } });
    expect(isFullPage(page) && page.properties.Priority).toMatchObject({ select: { name: "P1" } });
    expect(await code(n.pages.create({ parent: { data_source_id: ds() }, properties: { Name: { title: title("x") }, Severity: { select: { name: "high" } } } as never }))).toMatchObject({ code: APIErrorCode.ValidationError, message: "Severity is not a property that exists." });
    expect(await code(n.pages.create({ parent: { data_source_id: ds() }, properties: { Status: { status: { name: "Blocked" } } } as never }))).toMatchObject({ code: APIErrorCode.ValidationError });
    expect(await code(n.pages.retrieve({ page_id: "00000000-0000-4000-8000-000000000000" }))).toMatchObject({ code: APIErrorCode.ObjectNotFound, status: 404 });
    const updated = await n.pages.update({ page_id: page.id, properties: { Status: { status: { name: "Done" } }, Fixed: { checkbox: true } } });
    expect(isFullPage(updated) && updated.properties.Fixed).toMatchObject({ checkbox: true });
    await n.pages.update({ page_id: page.id, in_trash: true });
    expect(await code(n.pages.update({ page_id: page.id, properties: { Points: { number: 5 } } }))).toMatchObject({ code: APIErrorCode.ValidationError });
    expect((await n.dataSources.query({ data_source_id: ds() })).results).toHaveLength(4);
  });

  it("accepts ids without dashes, as Notion does", async () => {
    expect((await n.pages.retrieve({ page_id: wiki().replace(/-/g, "") })).id).toBe(wiki());
  });
});

describe("blocks and comments", () => {
  it("appends, lists, edits and deletes blocks, within Notion's limits", async () => {
    const before = await n.blocks.children.list({ block_id: wiki() });
    expect(before.results.length).toBe(3);
    const added = await n.blocks.children.append({ block_id: wiki(), children: [{ paragraph: { rich_text: title("Escalate P0s within 15 minutes.") } }, { to_do: { rich_text: title("Add the pager rotation"), checked: false } }] });
    expect(added.results).toHaveLength(2);
    const done = await n.blocks.update({ block_id: added.results[1].id, to_do: { checked: true } });
    expect((done as unknown as { to_do: { checked: boolean } }).to_do.checked).toBe(true);
    await n.blocks.delete({ block_id: added.results[0].id });
    expect((await n.blocks.children.list({ block_id: wiki() })).results).toHaveLength(4);
    expect(await code(n.blocks.children.append({ block_id: wiki(), children: [{ paragraph: { rich_text: title("x".repeat(2001)) } }] }))).toMatchObject({ code: APIErrorCode.ValidationError });
    const many = Array.from({ length: 101 }, () => ({ paragraph: { rich_text: title("x") } }));
    expect(await code(n.blocks.children.append({ block_id: wiki(), children: many }))).toMatchObject({ code: APIErrorCode.ValidationError });
  });

  it("creates child pages under a page and comments on it", async () => {
    const child = await n.pages.create({ parent: { page_id: wiki() }, properties: { title: { title: title("Postmortems") } }, children: [{ heading_2: { rich_text: title("Template") } }] });
    expect((await n.blocks.children.list({ block_id: child.id })).results).toHaveLength(1);
    expect((await n.blocks.children.list({ block_id: wiki() })).results.some((b) => (b as { type?: string }).type === "child_page")).toBe(true);
    const c = await n.comments.create({ parent: { page_id: wiki() }, rich_text: title("Moved the template to Postmortems.") });
    expect(c.object).toBe("comment");
    expect((await n.comments.list({ block_id: wiki() })).results).toHaveLength(2);
  });
});

describe("faults and webhooks", () => {
  it("rate limits with Notion's error, and signs webhook deliveries", async () => {
    await ctl(sim(), "POST", "/network", { profile: { "POST /v1/pages": { reject: { on_calls: [1], status: 429 } } } });
    expect(await code(n.pages.create({ parent: { page_id: wiki() }, properties: { title: { title: title("x") } } }))).toMatchObject({ code: APIErrorCode.RateLimited, status: 429 });
    await ctl(sim(), "POST", "/network", { profile: {} });
    const got: { sig: string; body: string }[] = [];
    const hook = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        got.push({ sig: String(req.headers["x-notion-signature"]), body });
        res.end("ok");
      });
    });
    await new Promise<void>((ok) => hook.listen(0, "127.0.0.1", ok));
    try {
      sim().forwards = [`http://127.0.0.1:${(hook.address() as { port: number }).port}/notion`];
      await n.pages.create({ parent: { data_source_id: ds() }, properties: { Name: { title: title("Hooked") } } });
      await ctl(sim(), "POST", "/settle");
      expect(got).toHaveLength(1);
      expect(JSON.parse(got[0].body).type).toBe("page.created");
      expect(got[0].sig).toBe(`sha256=${hmacHex(NOTION_VERIFICATION_TOKEN, got[0].body)}`);
    } finally {
      hook.close();
    }
  });
});
