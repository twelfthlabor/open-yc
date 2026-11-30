// The QuickBooks Online simulator, driven only through node-quickbooks.
import QuickBooks from "node-quickbooks";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { REALM, quickbooks as vendor } from "../src/sims/quickbooks.ts";
import { boot, ctl } from "./helpers.ts";

type Any = Record<string, any>;
let env: Awaited<ReturnType<typeof boot>>;
let qbo: Any;
const sim = () => env.sim("quickbooks");

beforeAll(async () => {
  env = await boot([vendor], { quickbooks: "books" });
  // node-quickbooks reads its endpoint from this static when a client is constructed.
  (QuickBooks as unknown as Any).V3_ENDPOINT_BASE_URL = `${sim().baseUrl}/v3/company/`;
  qbo = new (QuickBooks as unknown as new (...a: unknown[]) => Any)("client-id", "client-secret", "access-token", false, REALM, true, false, 75, "2.0");
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("books");
});

/** node-quickbooks is callback-based: call(name, ...args) resolves the result or rejects with the Fault body. */
function call(method: string, ...args: unknown[]): Promise<Any> {
  return new Promise((resolve, reject) => qbo[method](...args, (err: unknown, data: Any) => (err ? reject(err) : resolve(data))));
}

async function faultCode(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as Any;
  const body = e?.response?.data ?? e;
  return body?.Fault?.Error?.[0]?.code;
}

describe("customers and queries", () => {
  it("creates, refuses duplicate names, and queries with the QBO language", async () => {
    const c = await call("createCustomer", { DisplayName: "Pier 39 Kiosk", PrimaryEmailAddr: { Address: "hello@pier39.example" } });
    expect(c.SyncToken).toBe("0");
    expect(await faultCode(call("createCustomer", { DisplayName: "northwind cafe" }))).toBe("6240");
    const like = await call("findCustomers", [{ field: "DisplayName", value: "%Cafe%", operator: "LIKE" }]);
    expect(like.QueryResponse.Customer.map((x: Any) => x.DisplayName)).toEqual(["Northwind Cafe"]);
    // Inactive names are hidden unless the query mentions Active.
    const all = await call("findCustomers", { asc: "DisplayName" });
    expect(all.QueryResponse.Customer.map((x: Any) => x.DisplayName)).toEqual(["Lumen Bakery", "Northwind Cafe", "Pier 39 Kiosk"]);
    const withInactive = await call("findCustomers", [{ field: "Active", value: [true, false], operator: "IN" }]);
    expect(withInactive.QueryResponse.Customer).toHaveLength(4);
    const count = await call("findCustomers", { count: true });
    expect(count.QueryResponse.totalCount).toBe(3);
  });

  it("rejects OR in a query, as QBO does", async () => {
    expect(await faultCode(call("findCustomers", "where DisplayName = 'A' or DisplayName = 'B'"))).toBe("4000");
  });

  it("enforces SyncToken and keeps fields on a sparse update", async () => {
    const [nw] = (await call("findCustomers", { DisplayName: "Northwind Cafe" })).QueryResponse.Customer;
    const updated = await call("updateCustomer", { Id: nw.Id, SyncToken: nw.SyncToken, Notes: "Pays late" });
    expect(updated.SyncToken).toBe(String(Number(nw.SyncToken) + 1));
    expect(updated.PrimaryEmailAddr.Address).toBe("ap@northwind.example");
    expect(await faultCode(call("updateCustomer", { Id: nw.Id, SyncToken: nw.SyncToken, Notes: "Stale write" }))).toBe("5010");
    // An open balance blocks making the customer inactive.
    expect(updated.Balance).toBe(530);
    expect(await faultCode(call("updateCustomer", { Id: nw.Id, SyncToken: updated.SyncToken, Active: false }))).toBe("6540");
  });
});

describe("invoices and payments", () => {
  it("invoices on Net 30, applies a partial payment, and refuses overpaying", async () => {
    const [lumen] = (await call("findCustomers", { DisplayName: "Lumen Bakery" })).QueryResponse.Customer;
    const inv = await call("createInvoice", { CustomerRef: { value: lumen.Id }, Line: [{ DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: "22" }, Qty: 2 } }] });
    expect(inv.TotalAmt).toBe(300);
    expect(inv.Balance).toBe(300);
    expect(Date.parse(inv.DueDate) - Date.parse(inv.TxnDate)).toBe(30 * 864e5);
    expect(inv.Line.at(-1).DetailType).toBe("SubTotalLineDetail");
    const pay = await call("createPayment", { CustomerRef: { value: lumen.Id }, TotalAmt: 100, Line: [{ Amount: 100, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] });
    expect(pay.UnappliedAmt).toBe(0);
    expect((await call("getInvoice", inv.Id)).Balance).toBe(200);
    expect(await faultCode(call("createPayment", { CustomerRef: { value: lumen.Id }, TotalAmt: 500, Line: [{ Amount: 500, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] }))).toBe("6000");
    // An invoice with a payment can't be voided; deleting the payment reopens it.
    expect(await faultCode(call("voidInvoice", inv.Id))).toBe("6480");
    await call("deletePayment", pay.Id);
    expect((await call("getInvoice", inv.Id)).Balance).toBe(300);
    const voided = await call("voidInvoice", inv.Id);
    expect((voided.Invoice ?? voided).TotalAmt).toBe(0);
  });

  it("validates lines and decrements tracked inventory", async () => {
    const [nw] = (await call("findCustomers", { DisplayName: "Northwind Cafe" })).QueryResponse.Customer;
    expect(await faultCode(call("createInvoice", { CustomerRef: { value: nw.Id }, Line: [{ DetailType: "SalesItemLineDetail", Amount: 99, SalesItemLineDetail: { ItemRef: { value: "21" }, Qty: 1, UnitPrice: 38 } }] }))).toBe("6070");
    expect(await faultCode(call("createInvoice", { Line: [] }))).toBe("2020");
    await call("createInvoice", { CustomerRef: { value: nw.Id }, Line: [{ DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: "21" }, Qty: 5 } }] });
    const [beans] = (await call("findItems", { Name: "House Blend 1kg (wholesale)" })).QueryResponse.Item;
    expect(beans.QtyOnHand).toBe(45);
    const overdue = await call("findInvoices", [{ field: "Balance", value: 0, operator: ">" }, { field: "DueDate", value: "2026-01-01", operator: "<" }]);
    expect(overdue.QueryResponse.Invoice.map((i: Any) => i.TotalAmt)).toEqual([530]);
    expect((await ctl(sim(), "GET", "/events")).body.map((e: Any) => e.type)).toEqual(["Invoice.Create"]);
  });

  it("reads company info and rejects another company's realm", async () => {
    expect((await call("getCompanyInfo", REALM)).CompanyName).toBe("Harbor Coffee LLC");
    const r = await fetch(`${sim().baseUrl}/v3/company/123/customer/1`, { headers: { authorization: "Bearer x" } });
    expect(r.status).toBe(403);
  });
});
