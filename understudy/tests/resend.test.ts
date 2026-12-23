// The Resend simulator, driven only through the official `resend` SDK.
import { createServer } from "node:http";
import { Resend } from "resend";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resend as vendor, RESEND_WEBHOOK_SECRET } from "../src/sims/resend.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let r: Resend;
const sim = () => env.sim("resend");

beforeAll(async () => {
  env = await boot([vendor], { resend: "newsletter" });
  r = new Resend("re_test_understudy", { baseUrl: sim().baseUrl });
});
afterAll(() => env.close());
beforeEach(async () => {
  sim().forwards = [];
  await sim().reset("newsletter");
});

const FROM = "Harbor Labs <news@mail.harborlabs.example>";

describe("emails", () => {
  it("sends, reads back and lists", async () => {
    const { data, error } = await r.emails.send({ from: FROM, to: "ben@example.com", subject: "Hi", html: "<p>Hi</p>" });
    expect(error).toBeNull();
    expect(data!.id).toMatch(/^[0-9a-f-]{36}$/);
    const got = await r.emails.get(data!.id);
    expect(got.data).toMatchObject({ object: "email", subject: "Hi", to: ["ben@example.com"], last_event: "delivered" });
    const page = await r.emails.list({ limit: 2 });
    expect(page.data!.data).toHaveLength(2);
    expect(page.data!.has_more).toBe(true);
  });

  it("refuses unverified domains and missing fields with Resend's errors", async () => {
    const bad = await r.emails.send({ from: "me@unverified.example", to: "a@example.com", subject: "x", text: "x" });
    expect(bad.error).toMatchObject({ statusCode: 403, name: "validation_error" });
    expect(bad.error!.message).toContain("unverified.example domain is not verified");
    const noSubject = await r.emails.send({ from: FROM, to: "a@example.com", text: "x" } as never);
    expect(noSubject.error).toMatchObject({ statusCode: 422, name: "missing_required_field" });
    const testing = await r.emails.send({ from: "onboarding@resend.dev", to: "delivered@resend.dev", subject: "ok", text: "ok" });
    expect(testing.error).toBeNull();
    const nokey = await new Resend("bad_key", { baseUrl: sim().baseUrl }).emails.list();
    expect(nokey.error).toMatchObject({ statusCode: 403, name: "invalid_api_key" });
  });

  it("bounces and complains through Resend's test inboxes", async () => {
    const b = await r.emails.send({ from: FROM, to: "bounced@resend.dev", subject: "x", text: "x" });
    expect((await r.emails.get(b.data!.id)).data!.last_event).toBe("bounced");
    const c = await r.emails.send({ from: FROM, to: "complained@resend.dev", subject: "x", text: "x" });
    expect((await r.emails.get(c.data!.id)).data!.last_event).toBe("complained");
  });

  it("schedules, cancels, and sends on the simulated clock", async () => {
    const at = new Date(sim().clock + 2 * 3_600_000).toISOString();
    const a = await r.emails.send({ from: FROM, to: "ada@example.com", subject: "Later", text: "x", scheduledAt: at });
    const b = await r.emails.send({ from: FROM, to: "ben@example.com", subject: "Never", text: "x", scheduledAt: at });
    expect((await r.emails.get(a.data!.id)).data!.last_event).toBe("scheduled");
    await r.emails.cancel(b.data!.id);
    expect((await r.emails.cancel(b.data!.id)).error).toMatchObject({ statusCode: 422 });
    await ctl(sim(), "POST", "/clock", { advance: "3h" });
    expect((await r.emails.get(a.data!.id)).data!.last_event).toBe("delivered");
    expect((await r.emails.get(b.data!.id)).data!.last_event).toBe("canceled");
    const sent = (await ctl(sim(), "GET", "/events")).body.filter((e: { type: string }) => e.type === "email.sent");
    expect(sent.map((e: { data: { data: { subject: string } } }) => e.data.data.subject)).toEqual(["Later"]);
  });

  it("sends batches all-or-nothing", async () => {
    const ok = await r.batch.send([
      { from: FROM, to: "a@example.com", subject: "1", text: "1" },
      { from: FROM, to: "b@example.com", subject: "2", text: "2" },
    ]);
    expect(ok.data!.data).toHaveLength(2);
    const before = Object.keys(sim().state.emails).length;
    const bad = await r.batch.send([
      { from: FROM, to: "a@example.com", subject: "1", text: "1" },
      { from: FROM, to: "not-an-address", subject: "2", text: "2" },
    ]);
    expect(bad.error!.message).toContain("emails[1]");
    expect(Object.keys(sim().state.emails).length).toBe(before);
  });

  it("replays idempotent sends and rejects a reused key with a new payload", async () => {
    const a = await r.emails.send({ from: FROM, to: "a@example.com", subject: "once", text: "x" }, { idempotencyKey: "k1" });
    const b = await r.emails.send({ from: FROM, to: "a@example.com", subject: "once", text: "x" }, { idempotencyKey: "k1" });
    expect(b.data!.id).toBe(a.data!.id);
    const c = await r.emails.send({ from: FROM, to: "a@example.com", subject: "twice", text: "x" }, { idempotencyKey: "k1" });
    expect(c.error).toMatchObject({ statusCode: 409, name: "invalid_idempotent_request" });
  });
});

describe("domains and contacts", () => {
  it("adds, verifies and removes a domain, then sends from it", async () => {
    const d = await r.domains.create({ name: "news.example.org" });
    expect(d.data).toMatchObject({ name: "news.example.org", status: "not_started" });
    expect((await r.emails.send({ from: "x@news.example.org", to: "a@example.com", subject: "x", text: "x" })).error!.statusCode).toBe(403);
    await r.domains.verify(d.data!.id);
    expect((await r.domains.get(d.data!.id)).data!.status).toBe("verified");
    expect((await r.emails.send({ from: "x@news.example.org", to: "a@example.com", subject: "x", text: "x" })).error).toBeNull();
    expect((await r.domains.create({ name: "news.example.org" })).error!.statusCode).toBe(403);
    expect((await r.domains.remove(d.data!.id)).data).toMatchObject({ deleted: true });
  });

  it("manages contacts by id or email", async () => {
    const c = await r.contacts.create({ email: "dev@example.com", firstName: "Dev" });
    expect(c.data!.object).toBe("contact");
    expect((await r.contacts.get({ email: "dev@example.com" })).data).toMatchObject({ first_name: "Dev", unsubscribed: false });
    await r.contacts.update({ email: "dev@example.com", unsubscribed: true });
    expect((await r.contacts.get({ id: c.data!.id })).data!.unsubscribed).toBe(true);
    expect((await r.contacts.create({ email: "dev@example.com" })).error!.statusCode).toBe(409);
    expect((await r.contacts.list()).data!.data).toHaveLength(4);
    expect((await r.contacts.remove({ email: "dev@example.com" })).data).toMatchObject({ deleted: true });
  });
});

describe("webhooks", () => {
  it("signs deliveries so the SDK's own verify accepts them", async () => {
    const got: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];
    const hook = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        got.push({ headers: req.headers, body });
        res.end("ok");
      });
    });
    await new Promise<void>((ok) => hook.listen(0, "127.0.0.1", ok));
    try {
      sim().forwards = [`http://127.0.0.1:${(hook.address() as { port: number }).port}/resend`];
      await r.emails.send({ from: FROM, to: "bounced@resend.dev", subject: "x", text: "x" });
      await ctl(sim(), "POST", "/settle");
      const verify = (g: (typeof got)[number], body = g.body) =>
        r.webhooks.verify({ payload: body, headers: { id: String(g.headers["svix-id"]), timestamp: String(g.headers["svix-timestamp"]), signature: String(g.headers["svix-signature"]) }, webhookSecret: RESEND_WEBHOOK_SECRET }) as unknown as { type: string };
      expect(got.map((g) => verify(g).type)).toEqual(["email.sent", "email.bounced"]);
      expect(() => verify(got[0], `${got[0].body} `)).toThrow();
    } finally {
      hook.close();
    }
  });
});
