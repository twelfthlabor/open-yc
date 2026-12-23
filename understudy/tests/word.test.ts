// The Word simulator (Microsoft Graph drive items), driven only through @microsoft/microsoft-graph-client.
// Documents are built with the independent `docx` package, so the simulator reads real Word files.
import { Client, type Context, HTTPMessageHandler, type Middleware, ResponseType } from "@microsoft/microsoft-graph-client";
import { Document, HeadingLevel, Packer, Paragraph } from "docx";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { word as vendor } from "../src/sims/word.ts";
import { boot, ctl } from "./helpers.ts";

type Any = Record<string, any>;
let env: Awaited<ReturnType<typeof boot>>;
let graph: Client;
const sim = () => env.sim("word");
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

beforeAll(async () => {
  env = await boot([vendor], { word: "documents" });
  // The Graph client sends tokens only to https Graph hosts and strips them elsewhere, so over local
  // http a middleware in the SDK's own chain adds it. Under understudy exec, plain Client.init works,
  // because requests go to https://graph.microsoft.com (see tests/proxy.test.ts).
  class LocalToken implements Middleware {
    next?: Middleware;
    async execute(ctx: Context) {
      ctx.options = { ...ctx.options, headers: { ...(ctx.options?.headers as Record<string, string>), Authorization: "Bearer understudy-token" } };
      await this.next!.execute(ctx);
    }
    setNext(next: Middleware) {
      this.next = next;
    }
  }
  const token = new LocalToken();
  token.setNext(new HTTPMessageHandler());
  graph = Client.initWithMiddleware({ baseUrl: sim().baseUrl, middleware: token });
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("documents");
});

async function graphError(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as { statusCode?: number; code?: string };
  return `${e.statusCode} ${e.code}`;
}

async function report(title: string, body: string) {
  const doc = new Document({ sections: [{ children: [new Paragraph({ text: title, heading: HeadingLevel.HEADING_1 }), new Paragraph({ text: body })] }] });
  return Packer.toBuffer(doc);
}

const put = (path: string, data: Buffer, query = "") => graph.api(`/me/drive/root:${path}:/content${query}`).header("Content-Type", DOCX).put(data);
const docState = async (name: string) => Object.values((await ctl(sim(), "GET", "/state")).body.items as Record<string, Any>).find((i) => i.name === name)!;

describe("files and folders", () => {
  it("lists folders first, resolves paths, and reads the signed-in user", async () => {
    const root = await graph.api("/me/drive/root/children").get();
    expect(root.value.map((i: Any) => i.name)).toEqual(["Contracts", "Reports", "Templates", "notes.txt"]);
    const msa = await graph.api("/me/drive/root:/Contracts/Northwind MSA.docx").get();
    expect(msa.file.mimeType).toBe(DOCX);
    expect(msa.parentReference.path).toBe("/drive/root:/Contracts");
    expect(msa["@microsoft.graph.downloadUrl"]).toMatch(/\/_content\//);
    expect((await graph.api("/me").get()).mail).toBe("ada@harbor.example");
    expect(await graphError(graph.api("/me/drive/root:/Nope.docx").get())).toBe("404 itemNotFound");
  });

  it("creates, moves, copies, shares and deletes", async () => {
    const archive = await graph.api("/me/drive/root/children").post({ name: "Archive", folder: {}, "@microsoft.graph.conflictBehavior": "fail" });
    expect(await graphError(graph.api("/me/drive/root/children").post({ name: "archive", folder: {} }))).toBe("409 nameAlreadyExists");
    const notes = await graph.api("/me/drive/root:/notes.txt").get();
    const moved = await graph.api(`/me/drive/items/${notes.id}`).patch({ parentReference: { id: archive.id }, name: "2025 notes.txt" });
    expect(moved.parentReference.path).toBe("/drive/root:/Archive");
    expect(await graphError(graph.api(`/me/drive/items/${archive.id}`).patch({ parentReference: { id: archive.id } }))).toBe("400 invalidRequest");
    const msa = await graph.api("/me/drive/root:/Contracts/Northwind MSA.docx").get();
    const copy = await graph.api(`/me/drive/items/${msa.id}/copy`).responseType(ResponseType.RAW).post({ parentReference: { id: archive.id }, name: "MSA copy.docx" });
    expect(copy.status).toBe(202);
    const monitor = await (await fetch(copy.headers.get("location")!)).json();
    expect(monitor.status).toBe("completed");
    expect((await graph.api(`/me/drive/items/${monitor.resourceId}`).get()).name).toBe("MSA copy.docx");
    const link = await graph.api(`/me/drive/items/${msa.id}/createLink`).post({ type: "view", scope: "organization" });
    expect(link.roles).toEqual(["read"]);
    expect(link.link.webUrl).toMatch(/^https:\/\/harbor-my\.sharepoint\.com\//);
    await graph.api(`/me/drive/items/${archive.id}`).delete();
    expect(await graphError(graph.api(`/me/drive/items/${monitor.resourceId}`).get())).toBe("404 itemNotFound");
  });

  it("pages children with @odata.nextLink", async () => {
    const first = await graph.api("/me/drive/root/children").top(2).get();
    expect(first.value).toHaveLength(2);
    // The SDK follows full URLs only on Graph hosts, so here the link is followed by its path.
    const second = await graph.api(String(first["@odata.nextLink"]).replace(/^.*\/v1\.0/, "")).get();
    expect(second.value.map((i: Any) => i.name)).toEqual(["Templates", "notes.txt"]);
    expect(second["@odata.nextLink"]).toBeUndefined();
  });
});

describe("Word documents", () => {
  it("reads the paragraphs of an uploaded .docx and finds it by its text", async () => {
    const created = await put("/Reports/Refund summary.docx", await report("Refund summary", "Northwind was charged twice for order 1042 and refunded $36.00."));
    expect(created.name).toBe("Refund summary.docx");
    const state = await docState("Refund summary.docx");
    expect(state.paragraphs).toEqual([{ style: "Heading1", text: "Refund summary" }, { style: "Normal", text: "Northwind was charged twice for order 1042 and refunded $36.00." }]);
    const hits = await graph.api("/me/drive/root/search(q='charged twice')").get();
    expect(hits.value.map((i: Any) => i.name)).toEqual(["Refund summary.docx"]);
    expect((await ctl(sim(), "GET", "/events")).body.map((e: Any) => e.type)).toEqual(["driveItem.created"]);
  });

  it("honors conflict behavior and If-Match, and keeps versions", async () => {
    const v1 = await put("/Reports/Plan.docx", await report("Plan", "Draft one."));
    expect(await graphError(put("/Reports/Plan.docx", await report("Plan", "x"), "?@microsoft.graph.conflictBehavior=fail"))).toBe("409 nameAlreadyExists");
    const renamed = await put("/Reports/Plan.docx", await report("Plan", "x"), "?@microsoft.graph.conflictBehavior=rename");
    expect(renamed.name).toBe("Plan 1.docx");
    const v2 = await graph.api("/me/drive/root:/Reports/Plan.docx:/content").header("Content-Type", DOCX).header("If-Match", v1.eTag).put(await report("Plan", "Draft two."));
    expect(await graphError(graph.api("/me/drive/root:/Reports/Plan.docx:/content").header("Content-Type", DOCX).header("If-Match", v1.eTag).put(await report("Plan", "Stale.")))).toBe("412 preconditionFailed");
    const versions = await graph.api(`/me/drive/items/${v2.id}/versions`).get();
    expect(versions.value.map((v: Any) => v.id)).toEqual(["2.0", "1.0"]);
    await graph.api(`/me/drive/items/${v2.id}/versions/1.0/restoreVersion`).post({});
    expect((await docState("Plan.docx")).text).toBe("Plan\nDraft one.");
  });

  it("downloads the bytes back and converts Word files to PDF", async () => {
    const bytes = await report("Board memo", "Approve the 2026 budget.");
    const item = await put("/Reports/Board memo.docx", bytes);
    const back = Buffer.from(await graph.api(`/me/drive/items/${item.id}/content`).responseType(ResponseType.ARRAYBUFFER).get());
    expect(back.equals(bytes)).toBe(true);
    const pdf = Buffer.from(await graph.api(`/me/drive/items/${item.id}/content?format=pdf`).responseType(ResponseType.ARRAYBUFFER).get());
    expect(pdf.subarray(0, 8).toString()).toBe("%PDF-1.4");
    expect(pdf.toString("latin1")).toContain("(Approve the 2026 budget.) Tj");
    const notes = await graph.api("/me/drive/root:/notes.txt").get();
    expect(await graphError(graph.api(`/me/drive/items/${notes.id}/content?format=pdf`).get())).toBe("406 notSupported");
  });

  it("records why a file named .docx couldn't be read", async () => {
    await put("/Reports/broken.docx", Buffer.from("not a zip at all"));
    expect((await docState("broken.docx")).docx_error).toBe("not a zip file");
  });
});

it("rejects requests without a token", async () => {
  const r = await fetch(`${sim().baseUrl}/v1.0/me/drive/root/children`);
  expect(r.status).toBe(401);
});
