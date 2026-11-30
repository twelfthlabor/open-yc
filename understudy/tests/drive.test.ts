// The Google Drive simulator, driven only through the official @googleapis/drive client.
import { drive as driveClient, type drive_v3 } from "@googleapis/drive";
import { OAuth2Client } from "google-auth-library";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drive as vendor } from "../src/sims/drive.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let d: drive_v3.Drive;
const sim = () => env.sim("drive");

async function status(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as { status?: number; code?: number };
  return e.status ?? e.code;
}

const names = (r: { data: drive_v3.Schema$FileList }) => (r.data.files ?? []).map((f) => f.name).sort();
// googleapis-common applies a client-wide rootUrl to normal calls but not to media uploads,
// so uploads need it per call or they go to the real www.googleapis.com.
const upload = () => ({ rootUrl: `${sim().baseUrl}/` });
const one = async (q: string) => (await d.files.list({ q })).data.files![0];

beforeAll(async () => {
  env = await boot([vendor], { drive: "team" });
  const auth = new OAuth2Client();
  auth.setCredentials({ access_token: "ya29.understudy-test" });
  d = driveClient({ version: "v3", auth, rootUrl: `${sim().baseUrl}/` });
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("team");
});

describe("search", () => {
  it("runs Drive's query language", async () => {
    const reports = await one("name = 'Reports' and mimeType = 'application/vnd.google-apps.folder'");
    expect(names(await d.files.list({ q: `'${reports.id}' in parents and trashed = false` }))).toEqual(["export-2025-12.csv", "export-2026-01.csv"]);
    expect(names(await d.files.list({ q: "name contains 'export' and not name contains '2025'" }))).toEqual(["export-2026-01.csv"]);
    expect(names(await d.files.list({ q: "starred = true or fullText contains 'Northwind master'" }))).toEqual(["Northwind MSA.pdf", "Roadmap notes.txt"]);
    expect(names(await d.files.list({ q: "'legal@northwind.example' in readers" }))).toEqual(["Northwind MSA.pdf"]);
    expect(names(await d.files.list({ q: "trashed = true" }))).toEqual(["old-logo.png"]);
    expect(names(await d.files.list({ q: "'root' in parents and mimeType != 'application/vnd.google-apps.folder'" }))).toEqual(["Roadmap notes.txt"]);
    expect(await status(d.files.list({ q: "name = 'unterminated" }))).toBe(400);
  });

  it("applies fields masks and pages", async () => {
    const r = await d.files.list({ pageSize: 2, fields: "nextPageToken, files(id, name)" });
    expect(r.data.files!.map((f) => Object.keys(f).sort())).toEqual([
      ["id", "name"],
      ["id", "name"],
    ]);
    expect(r.data.nextPageToken).toBeDefined();
    const all: string[] = [];
    let token: string | undefined;
    do {
      const page = await d.files.list({ pageSize: 2, pageToken: token, fields: "nextPageToken, files(name)" });
      all.push(...page.data.files!.map((f) => f.name!));
      token = page.data.nextPageToken ?? undefined;
    } while (token);
    expect(all).toHaveLength(6);
  });
});

describe("files", () => {
  it("uploads with multipart, downloads, updates content and moves between folders", async () => {
    const reports = await one("name = 'Reports'");
    const made = await d.files.create({ requestBody: { name: "summary.md", parents: [reports.id!] }, media: { mimeType: "text/markdown", body: "# January\nRevenue up 12%." }, fields: "id, name, mimeType, size, parents" }, upload());
    expect(made.data).toMatchObject({ name: "summary.md", mimeType: "text/markdown", size: "25", parents: [reports.id] });
    expect((await d.files.get({ fileId: made.data.id!, alt: "media" }, { responseType: "text" })).data).toBe("# January\nRevenue up 12%.");
    await d.files.update({ fileId: made.data.id!, media: { mimeType: "text/markdown", body: "# January\nRevenue up 14%." } }, upload());
    expect((await d.files.get({ fileId: made.data.id!, alt: "media" }, { responseType: "text" })).data).toContain("14%");
    const contracts = await one("name = 'Contracts'");
    const moved = await d.files.update({ fileId: made.data.id!, addParents: contracts.id!, removeParents: reports.id!, fields: "parents" });
    expect(moved.data.parents).toEqual([contracts.id]);
    expect(await status(d.files.update({ fileId: made.data.id!, addParents: reports.id! }))).toBe(403);
  });

  it("copies, shares, trashes and deletes folders with their contents", async () => {
    const notes = await one("name = 'Roadmap notes.txt'");
    expect((await d.files.copy({ fileId: notes.id!, requestBody: {} })).data.name).toBe("Copy of Roadmap notes.txt");
    expect((await d.permissions.create({ fileId: notes.id!, requestBody: { role: "writer", type: "user", emailAddress: "ada@harbor.example" } })).data.role).toBe("writer");
    expect((await d.permissions.list({ fileId: notes.id! })).data.permissions).toHaveLength(2);
    expect(await status(d.permissions.create({ fileId: notes.id!, requestBody: { role: "boss", type: "user", emailAddress: "x@y.z" } }))).toBe(400);
    await d.files.update({ fileId: notes.id!, requestBody: { trashed: true } });
    expect(names(await d.files.list({ q: "name contains 'Roadmap'" }))).toEqual(["Copy of Roadmap notes.txt"]);
    const reports = await one("name = 'Reports'");
    await d.files.delete({ fileId: reports.id! });
    expect(names(await d.files.list({ q: "name contains 'export'" }))).toEqual([]);
    expect(await status(d.files.get({ fileId: reports.id! }))).toBe(404);
    expect((await ctl(sim(), "GET", "/events")).body.map((e: { type: string }) => e.type)).toEqual(["file.created", "permission.created", "file.trashed", "file.deleted"]);
  });

  it("refuses requests without credentials and folder downloads", async () => {
    expect((await fetch(`${sim().baseUrl}/drive/v3/files`)).status).toBe(401);
    const folder = await one("name = 'Reports'");
    expect(await status(d.files.get({ fileId: folder.id!, alt: "media" }))).toBe(403);
  });
});
