// The Gmail simulator, driven only through the official @googleapis/gmail client.
import { gmail as gmailClient, type gmail_v1 } from "@googleapis/gmail";
import { OAuth2Client } from "google-auth-library";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { gmail as vendor } from "../src/sims/gmail.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let g: gmail_v1.Gmail;
const sim = () => env.sim("gmail");

const raw = (lines: string[], body: string) => Buffer.from(`${lines.join("\r\n")}\r\n\r\n${body}`).toString("base64url");

async function status(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as { status?: number; code?: number; message: string };
  return { status: e.status ?? e.code, message: e.message };
}

beforeAll(async () => {
  env = await boot([vendor], { gmail: "inbox" });
  const auth = new OAuth2Client();
  auth.setCredentials({ access_token: "ya29.understudy-test" });
  g = gmailClient({ version: "v1", auth, rootUrl: `${sim().baseUrl}/` });
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("inbox");
});

describe("reading", () => {
  it("lists with Gmail's search syntax, leaving spam out", async () => {
    expect((await g.users.getProfile({ userId: "me" })).data.emailAddress).toBe("agent@harbor.example");
    expect((await g.users.messages.list({ userId: "me", q: "is:unread" })).data.resultSizeEstimate).toBe(3);
    expect((await g.users.messages.list({ userId: "me", q: "from:ben@harbor.example" })).data.messages).toHaveLength(2);
    expect((await g.users.messages.list({ userId: "me", q: "export timing" })).data.messages).toHaveLength(1);
    expect((await g.users.messages.list({ userId: "me", q: "label:customers" })).data.messages).toHaveLength(1);
    expect((await g.users.messages.list({ userId: "me", q: "is:starred -is:unread" })).data.messages).toHaveLength(1);
    expect((await g.users.messages.list({ userId: "me", q: "prize" })).data.messages).toBeUndefined();
    expect((await g.users.messages.list({ userId: "me", q: "prize in:spam" })).data.messages).toHaveLength(1);
  });

  it("returns messages in each format and groups threads", async () => {
    const [first] = (await g.users.messages.list({ userId: "me", q: "subject:invoice" })).data.messages!;
    const full = await g.users.messages.get({ userId: "me", id: first.id! });
    expect(full.data.payload?.headers?.find((h) => h.name === "Subject")?.value).toBe("Invoice INV-2207 for January");
    expect(Buffer.from(full.data.payload!.body!.data!, "base64url").toString()).toContain("$1,240.00");
    const meta = await g.users.messages.get({ userId: "me", id: first.id!, format: "metadata", metadataHeaders: ["From"] });
    expect(meta.data.payload?.headers).toEqual([{ name: "From", value: "Billing <billing@vendor.example>" }]);
    const threads = await g.users.threads.list({ userId: "me", q: "on-call" });
    expect(threads.data.threads).toHaveLength(1);
    expect((await g.users.threads.get({ userId: "me", id: threads.data.threads![0].id! })).data.messages).toHaveLength(2);
  });
});

describe("writing", () => {
  it("sends a reply into the right thread, and records it as sent mail", async () => {
    const [complaint] = (await g.users.messages.list({ userId: "me", q: "from:priya" })).data.messages!;
    const original = await g.users.messages.get({ userId: "me", id: complaint.id!, format: "metadata", metadataHeaders: ["Message-ID"] });
    const msgId = original.data.payload!.headers![0].value!;
    const sent = await g.users.messages.send({ userId: "me", requestBody: { raw: raw(["To: priya@northwind.example", "Subject: Re: CSV export keeps timing out", `In-Reply-To: ${msgId}`], "We've shipped a fix. Please try again."), threadId: complaint.threadId! } });
    expect(sent.data.labelIds).toEqual(["SENT"]);
    expect(sent.data.threadId).toBe(complaint.threadId);
    expect((await ctl(sim(), "GET", "/events")).body[0]).toMatchObject({ type: "message.sent", data: { to: ["priya@northwind.example"], from: "agent@harbor.example" } });
    expect(await status(g.users.messages.send({ userId: "me", requestBody: { raw: raw(["Subject: no recipient"], "x") } }))).toMatchObject({ status: 400 });
  });

  it("labels, trashes and drafts", async () => {
    const label = await g.users.labels.create({ userId: "me", requestBody: { name: "Follow up" } });
    const [m] = (await g.users.messages.list({ userId: "me", q: "from:billing" })).data.messages!;
    await g.users.messages.modify({ userId: "me", id: m.id!, requestBody: { addLabelIds: [label.data.id!], removeLabelIds: ["INBOX"] } });
    expect((await g.users.messages.list({ userId: "me", q: 'label:"follow up"' })).data.messages).toHaveLength(1);
    expect(await status(g.users.messages.modify({ userId: "me", id: m.id!, requestBody: { addLabelIds: ["Label_99"] } }))).toMatchObject({ status: 400 });
    await g.users.messages.trash({ userId: "me", id: m.id! });
    expect((await g.users.messages.list({ userId: "me", q: "from:billing" })).data.messages).toBeUndefined();
    const draft = await g.users.drafts.create({ userId: "me", requestBody: { message: { raw: raw(["To: ben@harbor.example", "Subject: Saturday"], "I can cover it.") } } });
    expect((await g.users.drafts.list({ userId: "me" })).data.drafts).toHaveLength(1);
    await g.users.drafts.send({ userId: "me", requestBody: { id: draft.data.id! } });
    expect((await g.users.messages.list({ userId: "me", q: "in:sent subject:saturday" })).data.messages).toHaveLength(1);
  });

  it("refuses other mailboxes, missing credentials and unknown messages", async () => {
    expect(await status(g.users.messages.list({ userId: "someone@else.example" }))).toMatchObject({ status: 403 });
    expect(await status(g.users.messages.get({ userId: "me", id: "0000000000000000" }))).toMatchObject({ status: 404 });
    expect((await fetch(`${sim().baseUrl}/gmail/v1/users/me/profile`)).status).toBe(401);
  });
});
