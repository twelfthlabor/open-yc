// The Dropbox simulator, driven only through the official dropbox SDK.
import { createHash } from "node:crypto";
import { Dropbox } from "dropbox";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { contentHash, dropbox as vendor } from "../src/sims/dropbox.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let dbx: Dropbox;
const sim = () => env.sim("dropbox");

beforeAll(async () => {
  env = await boot([vendor], { dropbox: "studio" });
  const base = sim().baseUrl;
  dbx = new Dropbox({ accessToken: "sl.understudy", fetch: ((u: string, o: RequestInit) => fetch(u.replace(/^https:\/\/[^/]+/, base), o)) as never });
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("studio");
});

async function summary(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as { status?: number; error?: { error_summary?: string } };
  return `${e.status} ${e.error?.error_summary ?? ""}`;
}

describe("files", () => {
  it("lists folders, recursively and with cursors, case-insensitively", async () => {
    const top = await dbx.filesListFolder({ path: "" });
    expect(top.result.entries.map((e) => e.name)).toEqual(["Clients", "Templates"]);
    const first = await dbx.filesListFolder({ path: "/clients", recursive: true, limit: 3 });
    expect(first.result.has_more).toBe(true);
    const seen = [...first.result.entries];
    for (let page = first.result; page.has_more; ) {
      page = (await dbx.filesListFolderContinue({ cursor: page.cursor })).result;
      seen.push(...page.entries);
    }
    expect(seen).toHaveLength(7);
    expect(seen.map((e) => e.path_display)).toContain("/Clients/Northwind/Invoices/INV-1002.txt");
    expect(await summary(dbx.filesListFolder({ path: "/Nope" }))).toBe("409 path/not_found/..");
  });

  it("uploads, conflicts, autorenames, downloads with a real content hash", async () => {
    const bytes = Buffer.from("Invoice INV-1003: $900, unpaid.");
    const up = await dbx.filesUpload({ path: "/Clients/Lumen/Invoices/INV-1003.txt", contents: bytes });
    expect(up.result.content_hash).toBe(contentHash(bytes));
    expect(contentHash(Buffer.alloc(0))).toBe(createHash("sha256").update("").digest("hex"));
    expect(await summary(dbx.filesUpload({ path: "/Clients/Lumen/Invoices/INV-1003.txt", contents: Buffer.from("changed") }))).toBe("409 path/conflict/file/..");
    const same = await dbx.filesUpload({ path: "/Clients/Lumen/Invoices/INV-1003.txt", contents: bytes });
    expect(same.result.rev).toBe(up.result.rev);
    const renamed = await dbx.filesUpload({ path: "/Clients/Lumen/Invoices/INV-1003.txt", contents: Buffer.from("changed"), autorename: true });
    expect(renamed.result.name).toBe("INV-1003 (1).txt");
    const over = await dbx.filesUpload({ path: "/Clients/Lumen/Invoices/INV-1003.txt", contents: Buffer.from("v2"), mode: { ".tag": "update", update: up.result.rev } });
    expect(over.result.rev).not.toBe(up.result.rev);
    const down = (await dbx.filesDownload({ path: "/clients/lumen/invoices/inv-1003.txt" })).result as unknown as { fileBinary: Buffer; size: number };
    expect(down.fileBinary.toString()).toBe("v2");
    expect(down.size).toBe(2);
  });

  it("moves folders with their contents, copies, deletes, searches and shares", async () => {
    const moved = await dbx.filesMoveV2({ from_path: "/Clients/Northwind", to_path: "/Archive/Northwind" });
    expect(moved.result.metadata.path_display).toBe("/Archive/Northwind");
    expect((await dbx.filesGetMetadata({ path: "/Archive/Northwind/Invoices/INV-1001.txt" })).result.name).toBe("INV-1001.txt");
    expect(await summary(dbx.filesMoveV2({ from_path: "/Archive", to_path: "/Archive/Inner" }))).toBe("409 cant_move_folder_into_itself/..");
    await dbx.filesCopyV2({ from_path: "/Templates/Proposal.md", to_path: "/Clients/Lumen/Proposal.md" });
    const hits = await dbx.filesSearchV2({ query: "proposal", options: { file_extensions: ["md"] } });
    expect(hits.result.matches.map((m) => (m.metadata as { metadata: { path_display: string } }).metadata.path_display)).toEqual(["/Clients/Lumen/Proposal.md", "/Templates/Proposal.md"]);
    await dbx.filesDeleteV2({ path: "/Archive" });
    expect(await summary(dbx.filesGetMetadata({ path: "/Archive/Northwind" }))).toBe("409 path/not_found/..");
    const link = await dbx.sharingCreateSharedLinkWithSettings({ path: "/Templates/Proposal.md" });
    expect(link.result.url).toMatch(/^https:\/\/www\.dropbox\.com\/scl\/fi\//);
    expect(await summary(dbx.sharingCreateSharedLinkWithSettings({ path: "/Templates/Proposal.md" }))).toBe("409 shared_link_already_exists/..");
    expect((await ctl(sim(), "GET", "/events")).body.map((e: { type: string }) => e.type)).toEqual(["file.moved", "file.copied", "file.deleted", "file.shared"]);
    expect((await dbx.usersGetCurrentAccount()).result.email).toBe("agent@harbor.example");
  });
});
