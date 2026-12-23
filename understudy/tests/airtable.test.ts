// The Airtable simulator, driven only through the official `airtable` SDK.
import Airtable from "airtable";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { airtable as vendor } from "../src/sims/airtable.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
const sim = () => env.sim("airtable");
const leads = () => new Airtable({ apiKey: "pat_test", endpointUrl: sim().baseUrl, noRetryIfRateLimited: true }).base("appHarborCRM01")("Leads");
const names = (rs: readonly { get(f: string): unknown }[]) => rs.map((r) => r.get("Name"));

beforeAll(async () => {
  env = await boot([vendor], { airtable: "crm" });
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("crm");
});

async function fail(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as { error: string; statusCode: number; message: string };
  return { error: e.error, statusCode: e.statusCode, message: e.message };
}

describe("reading", () => {
  it("filters with formulas, sorts and pages", async () => {
    const hot = await leads().select({ filterByFormula: "AND({Hot}, {Stage} = 'Qualified')", sort: [{ field: "Value", direction: "desc" }] }).all();
    expect(names(hot)).toEqual(["Priya Shah", "Omar Haddad"]);
    const big = await leads().select({ filterByFormula: "{Value} >= 20000", fields: ["Name", "Value"] }).all();
    expect(names(big).sort()).toEqual(["Kenji Mori", "Omar Haddad", "Priya Shah"]);
    expect(big[0].get("Stage")).toBeUndefined();
    const overdue = await leads().select({ filterByFormula: "IS_BEFORE({Next follow-up}, TODAY())" }).all();
    expect(names(overdue)).toEqual(["Ana Ruiz"]);
    const search = await leads().select({ filterByFormula: "OR(FIND('security', LOWER({Notes})), {Company} = 'Brightside')" }).all();
    expect(names(search).sort()).toEqual(["Ana Ruiz", "Lena Vogt"]);
    const pages: number[] = [];
    await leads()
      .select({ pageSize: 4 })
      .eachPage((records, next) => {
        pages.push(records.length);
        next();
      });
    expect(pages).toEqual([4, 2]);
  });

  it("leaves empty fields out, as Airtable does", async () => {
    const [kenji] = await leads().select({ filterByFormula: "{Name} = 'Kenji Mori'" }).all();
    expect(Object.keys(kenji.fields)).not.toContain("Hot");
    expect(Object.keys(kenji.fields)).not.toContain("Next follow-up");
  });

  it("rejects bad formulas, unknown fields and views", async () => {
    expect(await fail(leads().select({ filterByFormula: "{Stage = 'x'" }).all())).toMatchObject({ error: "INVALID_FILTER_BY_FORMULA", statusCode: 422 });
    expect((await fail(leads().select({ filterByFormula: "{Status} = 'Won'" }).all())).message).toContain("Unknown field names: Status");
    expect(await fail(leads().select({ sort: [{ field: "Revenue", direction: "asc" }] }).all())).toMatchObject({ error: "UNKNOWN_FIELD_NAME" });
    expect(await fail(leads().select({ view: "Pipeline" }).all())).toMatchObject({ error: "VIEW_NAME_NOT_FOUND" });
    const other = new Airtable({ apiKey: "pat_test", endpointUrl: sim().baseUrl }).base("appHarborCRM01")("Deals");
    // The SDK reports every 404 as NOT_FOUND and keeps the server's message.
    expect(await fail(other.select().all())).toMatchObject({ error: "NOT_FOUND", statusCode: 404, message: "Could not find table Deals in application appHarborCRM01" });
  });
});

describe("writing", () => {
  it("creates, updates, replaces and deletes", async () => {
    const r = await leads().create({ Name: "Mei Lin", Company: "Orbit", Stage: "New", Value: 7500 });
    expect(r.id).toMatch(/^rec\w{14}$/);
    const u = await leads().update(r.id, { Stage: "Contacted", Hot: true });
    expect(u.get("Stage")).toBe("Contacted");
    expect(u.get("Company")).toBe("Orbit");
    const rep = await leads().replace(r.id, { Name: "Mei Lin" });
    expect(rep.get("Company")).toBeUndefined();
    const del = await leads().destroy(r.id);
    expect(del.id).toBe(r.id);
    expect(await fail(leads().find(r.id))).toMatchObject({ error: "NOT_FOUND", statusCode: 404 });
  });

  it("validates fields and select options unless typecast is on", async () => {
    expect(await fail(leads().create({ Name: "x", Revenue: 5 } as never))).toMatchObject({ error: "UNKNOWN_FIELD_NAME" });
    expect(await fail(leads().create({ Name: "x", Value: "lots" } as never))).toMatchObject({ error: "INVALID_VALUE_FOR_COLUMN" });
    expect(await fail(leads().create({ Name: "x", Stage: "Nurture" }))).toMatchObject({ error: "INVALID_MULTIPLE_CHOICE_OPTIONS" });
    const cast = await leads().create([{ fields: { Name: "x", Stage: "Nurture", Value: "1200" as never } }], { typecast: true });
    expect(cast[0].get("Stage")).toBe("Nurture");
    expect(cast[0].get("Value")).toBe(1200);
  });

  it("caps batches at 10 records, all or nothing", async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => ({ fields: { Name: `Lead ${i}` } }));
    expect(await fail(leads().create(eleven))).toMatchObject({ error: "INVALID_RECORDS" });
    const mixed = [{ fields: { Name: "ok" } }, { fields: { Name: "bad", Value: "x" as never } }];
    expect(await fail(leads().create(mixed))).toMatchObject({ error: "INVALID_VALUE_FOR_COLUMN" });
    expect(await leads().select().all()).toHaveLength(6);
    const two = await leads().create([{ fields: { Name: "A" } }, { fields: { Name: "B" } }]);
    expect(await leads().destroy(two.map((r) => r.id))).toHaveLength(2);
  });
});

describe("faults", () => {
  it("rate limits with Airtable's 429", async () => {
    await ctl(sim(), "POST", "/network", { profile: { "GET /v0/": { reject: { on_calls: [1], status: 429 } } } });
    expect(await fail(leads().select().all())).toMatchObject({ error: "TOO_MANY_REQUESTS", statusCode: 429 });
    expect(await leads().select().all()).toHaveLength(6);
  });
});
