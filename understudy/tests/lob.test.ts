// The Lob simulator, driven only through @lob/lob-typescript-sdk.
import { AddressesApi, AddressEditable, Configuration, LettersApi, LetterEditable, PostcardEditable, PostcardsApi, UsVerificationsApi, UsVerificationsWritable } from "@lob/lob-typescript-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { lob as vendor } from "../src/sims/lob.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let config: Configuration;
const sim = () => env.sim("lob");
const DAY = 864e5;

beforeAll(async () => {
  env = await boot([vendor], { lob: "mailroom" });
  config = new Configuration({ username: "test_understudy", basePath: `${sim().baseUrl}/v1` });
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("mailroom");
});

async function message(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as Error & { response?: { status: number } };
  return `${e.response?.status} ${e.message}`;
}

const to = { name: "Cleo Hart", address_line1: "12 Elm St", address_city: "Austin", address_state: "TX", address_zip: "78701" };

describe("addresses and verification", () => {
  it("creates, lists by metadata and validates addresses", async () => {
    const a = await new AddressesApi(config).create(new AddressEditable({ ...to, metadata: { customer: "cus_cleo" } }));
    expect(a.id).toMatch(/^adr_/);
    const listed = await new AddressesApi(config).list(10, undefined, undefined, undefined, undefined, { customer: "cus_ben" });
    expect(listed.data!.map((x) => x.name)).toEqual(["Ben Ortiz"]);
    expect(await message(new AddressesApi(config).create(new AddressEditable({ name: "X", address_line1: "1 Main St", address_state: "ZZ", address_zip: "12345" })))).toBe("422 address_state must be a 2 letter state short-name code");
  });

  it("verifies US addresses, including Lob's test keywords", async () => {
    const v = new UsVerificationsApi(config);
    const good = await v.verifySingle(new UsVerificationsWritable({ primary_line: "185 berry street", city: "San Francisco", state: "CA", zip_code: "94107" }));
    expect(good.deliverability).toBe("deliverable");
    expect(good.primary_line).toBe("185 BERRY ST");
    expect(good.components?.zip_code_plus_4).toMatch(/^\d{4}$/);
    const missing = await v.verifySingle(new UsVerificationsWritable({ primary_line: "deliverable_missing_unit", zip_code: "94107" }));
    expect(missing.deliverability).toBe("deliverable_missing_unit");
    expect((await v.verifySingle(new UsVerificationsWritable({ primary_line: "nowhere", zip_code: "94107" }))).deliverability).toBe("undeliverable");
  });
});

describe("mail", () => {
  it("sends a postcard idempotently, cancels inside the window, refuses after", async () => {
    const api = new PostcardsApi(config);
    const card = new PostcardEditable({ to, from: Object.keys((await ctl(sim(), "GET", "/state")).body.addresses)[0], front: "<html>Hi</html>", back: "<html>Thanks</html>", use_type: "marketing" });
    const first = await api.create(card, "order-1001");
    const again = await api.create(card, "order-1001");
    expect(again.id).toBe(first.id);
    // First Class: delivery is expected 5 days after the send date.
    expect(first.expected_delivery_date).toBe(new Date(Date.parse(String(first.send_date)) + 5 * DAY).toISOString().slice(0, 10));
    expect((await api.cancel(first.id)).deleted).toBe(true);
    const late = await api.create(new PostcardEditable({ to, front: "f", back: "b", use_type: "operational" }));
    await ctl(sim(), "POST", "/clock", { advance: "10m" });
    expect(await message(api.cancel(late.id))).toBe("422 postcard can no longer be canceled, it has already been sent to production");
    expect(await message(api.create(new PostcardEditable({ to, front: "f", back: "b", use_type: "marketing", size: "5x7" as never })))).toBe("422 size must be one of [4x6, 6x9, 6x11]");
  });

  it("tracks mail through delivery as the clock advances, with webhook events", async () => {
    const api = new PostcardsApi(config);
    const [seeded] = (await api.list()).data!;
    expect(seeded.tracking_events).toEqual([]);
    await ctl(sim(), "POST", "/clock", { advance: "2d" });
    expect((await api.get(seeded.id)).tracking_events!.map((t) => t.name)).toEqual(["Mailed", "In Transit"]);
    await ctl(sim(), "POST", "/clock", { advance: "4d" });
    expect((await api.get(seeded.id)).tracking_events!.at(-1)!.name).toBe("Delivered");
    const types = (await ctl(sim(), "GET", "/events")).body.map((e: { type: string }) => e.type);
    expect(types).toEqual(["postcard.mailed", "postcard.in_transit", "postcard.in_local_area", "postcard.processed_for_delivery", "postcard.delivered"]);
  });

  it("sends a certified letter and requires its fields", async () => {
    const api = new LettersApi(config);
    const from = Object.keys((await ctl(sim(), "GET", "/state")).body.addresses)[0];
    expect(await message(api.create(new LetterEditable({ to, from, file: "<html>Notice</html>", use_type: "operational" } as never)))).toBe("422 color is required");
    const letter = await api.create(new LetterEditable({ to, from, file: "<html>Notice</html>", color: false, extra_service: "certified" as never, use_type: "operational" }));
    expect(letter.id).toMatch(/^ltr_/);
    expect(letter.tracking_number).toMatch(/^9407\d{18}$/);
  });
});

it("rejects a bad API key", async () => {
  const bad = new PostcardsApi(new Configuration({ username: "nope", basePath: `${sim().baseUrl}/v1` }));
  expect(await message(bad.list())).toMatch(/^401 /);
});
