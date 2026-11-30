// The Shopify simulator, driven only through @shopify/admin-api-client.
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { createAdminApiClient } from "@shopify/admin-api-client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SHOPIFY_WEBHOOK_SECRET, shopify as vendor } from "../src/sims/shopify.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let client: ReturnType<typeof createAdminApiClient>;
const sim = () => env.sim("shopify");

beforeAll(async () => {
  env = await boot([vendor], { shopify: "store" });
  const base = sim().baseUrl;
  // The client always builds https://<store>; this sends its requests to the simulator.
  client = createAdminApiClient({ storeDomain: "harbor-coffee.myshopify.com", apiVersion: "2026-10", accessToken: "shpat_understudy", customFetchApi: (url, init) => fetch(String(url).replace("https://harbor-coffee.myshopify.com", base), init as RequestInit) });
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("store");
});

const PRODUCTS = `query ($q: String, $first: Int!, $after: String) {
  products(first: $first, after: $after, query: $q, sortKey: TITLE) {
    nodes { id title status totalInventory tags variants(first: 5) { nodes { sku price inventoryQuantity } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

describe("queries", () => {
  it("searches and pages products, and reports query cost", async () => {
    const r = await client.request(PRODUCTS, { variables: { q: "status:active tag:coffee", first: 10 } });
    expect(r.errors).toBeUndefined();
    expect(r.data.products.nodes.map((p: { title: string }) => p.title)).toEqual(["House Blend", "Swiss Water Decaf"]);
    expect(r.data.products.nodes[0].totalInventory).toBe(49);
    expect(r.extensions?.cost?.requestedQueryCost).toBeGreaterThan(10);
    expect(r.extensions?.cost?.throttleStatus?.maximumAvailable).toBe(2000);
    const first = await client.request(PRODUCTS, { variables: { first: 2 } });
    expect(first.data.products.pageInfo.hasNextPage).toBe(true);
    const next = await client.request(PRODUCTS, { variables: { first: 2, after: first.data.products.pageInfo.endCursor } });
    expect(next.data.products.nodes.map((p: { title: string }) => p.title)).toEqual(["Swiss Water Decaf", "Winter Reserve"]);
  });

  it("rejects unknown fields, a missing first, and over-cost queries the way Shopify does", async () => {
    const typo = await client.request(`{ shop { nmae } }`);
    expect(typo.errors?.graphQLErrors?.[0]?.message).toContain('Cannot query field "nmae" on type "Shop"');
    const noFirst = await client.request(`{ products { nodes { id } } }`);
    expect(noFirst.errors?.graphQLErrors?.[0]?.message).toBe("you must provide one of first or last");
    const huge = await client.request(`{ products(first: 250) { nodes { variants(first: 250) { nodes { id } } } } }`);
    expect(huge.errors?.graphQLErrors?.[0]?.extensions?.code).toBe("MAX_COST_EXCEEDED");
  });

  it("follows orders to customers and line items", async () => {
    const r = await client.request(`{ orders(first: 5, query: "fulfillment_status:unfulfilled financial_status:paid") { nodes { name totalPriceSet { shopMoney { amount } } customer { displayName numberOfOrders } lineItems(first: 5) { nodes { title quantity } } } } }`);
    expect(r.data.orders.nodes).toEqual([{ name: "#1002", totalPriceSet: { shopMoney: { amount: "18.00" } }, customer: { displayName: "Ben Ortiz", numberOfOrders: "2" }, lineItems: { nodes: [{ title: "House Blend - 340g", quantity: 1 }] } }]);
  });
});

describe("mutations", () => {
  it("creates products with userErrors and unique handles, updates variants, tags and deletes", async () => {
    const blank = await client.request(`mutation { productCreate(product: { title: "" }) { product { id } userErrors { field message } } }`);
    expect(blank.data.productCreate.userErrors).toEqual([{ field: ["title"], message: "Title can't be blank" }]);
    const made = await client.request(`mutation ($p: ProductCreateInput!) { productCreate(product: $p) { product { id handle variants(first: 1) { nodes { id title } } } userErrors { message } } }`, { variables: { p: { title: "House Blend", productType: "Coffee" } } });
    const product = made.data.productCreate.product;
    expect(product.handle).toBe("house-blend-1");
    const variantId = product.variants.nodes[0].id;
    const upd = await client.request(`mutation ($id: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $id, variants: $v) { productVariants { price inventoryQuantity } userErrors { message } } }`, { variables: { id: product.id, v: [{ id: variantId, price: "21.50", inventoryQuantity: 12 }] } });
    expect(upd.data.productVariantsBulkUpdate.productVariants).toEqual([{ price: "21.50", inventoryQuantity: 12 }]);
    const tagged = await client.request(`mutation ($id: ID!) { tagsAdd(id: $id, tags: ["limited", "limited"]) { node { ... on Product { tags } } userErrors { message } } }`, { variables: { id: product.id } });
    expect(tagged.data.tagsAdd.node.tags).toEqual(["limited"]);
    const del = await client.request(`mutation ($id: ID!) { productDelete(input: { id: $id }) { deletedProductId } }`, { variables: { id: product.id } });
    expect(del.data.productDelete.deletedProductId).toBe(product.id);
    expect((await ctl(sim(), "GET", "/events")).body.map((e: { type: string }) => e.type)).toEqual(["products/create", "products/update", "products/delete"]);
  });

  it("cancels an order with refund and restock, and refuses a fulfilled one", async () => {
    const orders = await client.request(`{ orders(first: 5) { nodes { id name } } }`);
    const byName = Object.fromEntries(orders.data.orders.nodes.map((o: { id: string; name: string }) => [o.name, o.id]));
    const CANCEL = `mutation ($id: ID!) { orderCancel(orderId: $id, reason: CUSTOMER, refund: true, restock: true) { job { done } orderCancelUserErrors { message code } } }`;
    expect((await client.request(CANCEL, { variables: { id: byName["#1001"] } })).data.orderCancel.orderCancelUserErrors[0].message).toBe("Cannot cancel a fulfilled order");
    expect((await client.request(CANCEL, { variables: { id: byName["#1002"] } })).data.orderCancel.job.done).toBe(true);
    const after = await client.request(`query ($id: ID!) { order(id: $id) { displayFinancialStatus cancelReason } }`, { variables: { id: byName["#1002"] } });
    expect(after.data.order).toEqual({ displayFinancialStatus: "REFUNDED", cancelReason: "CUSTOMER" });
    const stock = await client.request(PRODUCTS, { variables: { q: "sku:HB-340", first: 1 } });
    expect(stock.data.products.nodes[0].variants.nodes[0].inventoryQuantity).toBe(43);
  });
});

describe("webhooks and auth", () => {
  it("signs forwarded webhooks with X-Shopify-Hmac-Sha256", async () => {
    const got: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        got.push({ headers: req.headers, body });
        res.end("ok");
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as { port: number }).port;
    sim().forwards.push(`http://127.0.0.1:${port}/hooks`);
    try {
      await client.request(`mutation { productCreate(product: { title: "Cold Brew" }) { product { id } } }`);
      await ctl(sim(), "POST", "/settle", {});
      expect(got).toHaveLength(1);
      const expected = createHmac("sha256", SHOPIFY_WEBHOOK_SECRET).update(got[0].body).digest("base64");
      expect(got[0].headers["x-shopify-hmac-sha256"]).toBe(expected);
      expect(got[0].headers["x-shopify-topic"]).toBe("products/create");
    } finally {
      sim().forwards.length = 0;
      server.close();
    }
  });

  it("rejects a bad access token", async () => {
    const r = await fetch(`${sim().baseUrl}/admin/api/2026-10/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": "nope" }, body: JSON.stringify({ query: "{ shop { name } }" }) });
    expect(r.status).toBe(401);
  });
});
