// A local, stateful stand-in for Shopify's GraphQL Admin API, written from Shopify's public
// reference. Requests are parsed, validated and executed against a real GraphQL schema (a subset
// of Shopify's types), so a misspelled field fails the way it does on Shopify. Responses carry
// Shopify's query cost and leaky-bucket throttle status, and over-budget queries are THROTTLED.
// Point @shopify/admin-api-client at it with a customFetchApi that rewrites the store URL.
import { createHash, createHmac } from "node:crypto";
import { buildSchema, graphql, Kind, parse, validate, type DocumentNode, type SelectionSetNode } from "graphql";
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

/** HMAC key for `--forward shopify=URL` deliveries (X-Shopify-Hmac-Sha256, as Shopify signs webhooks). */
export const SHOPIFY_WEBHOOK_SECRET = "understudy-shopify-app-secret";

type Obj = Record<string, Json>;

const SDL = `
scalar DateTime
scalar Decimal
scalar Money
scalar HTML
scalar URL
scalar UnsignedInt64

interface Node { id: ID! }

enum CurrencyCode { USD }
enum ProductStatus { ACTIVE ARCHIVED DRAFT }
enum ProductSortKeys { CREATED_AT ID INVENTORY_TOTAL PRODUCT_TYPE TITLE UPDATED_AT VENDOR }
enum OrderSortKeys { CREATED_AT ID TOTAL_PRICE UPDATED_AT }
enum CustomerSortKeys { CREATED_AT ID NAME UPDATED_AT }
enum OrderDisplayFinancialStatus { AUTHORIZED PAID PARTIALLY_PAID PARTIALLY_REFUNDED PENDING REFUNDED VOIDED EXPIRED }
enum OrderDisplayFulfillmentStatus { FULFILLED IN_PROGRESS ON_HOLD OPEN PARTIALLY_FULFILLED PENDING_FULFILLMENT RESTOCKED SCHEDULED UNFULFILLED }
enum OrderCancelReason { CUSTOMER DECLINED FRAUD INVENTORY OTHER STAFF }

type PageInfo { hasNextPage: Boolean! hasPreviousPage: Boolean! startCursor: String endCursor: String }
type MoneyV2 { amount: Decimal! currencyCode: CurrencyCode! }
type MoneyBag { shopMoney: MoneyV2! presentmentMoney: MoneyV2! }
type ShopPlan { displayName: String! partnerDevelopment: Boolean! shopifyPlus: Boolean! }
type Shop implements Node { id: ID! name: String! email: String! myshopifyDomain: String! currencyCode: CurrencyCode! plan: ShopPlan! }

type Product implements Node {
  id: ID! title: String! handle: String! descriptionHtml: HTML! vendor: String! productType: String!
  status: ProductStatus! tags: [String!]! totalInventory: Int! createdAt: DateTime! updatedAt: DateTime!
  variants(first: Int, after: String, last: Int, before: String): ProductVariantConnection!
}
type ProductVariant implements Node { id: ID! title: String! sku: String price: Money! inventoryQuantity: Int product: Product! }
type Customer implements Node {
  id: ID! displayName: String! firstName: String lastName: String email: String tags: [String!]!
  numberOfOrders: UnsignedInt64! amountSpent: MoneyV2! createdAt: DateTime! updatedAt: DateTime!
  orders(first: Int, after: String, last: Int, before: String): OrderConnection!
}
type LineItem { id: ID! title: String! quantity: Int! sku: String originalUnitPriceSet: MoneyBag! variant: ProductVariant }
type Order implements Node {
  id: ID! name: String! email: String createdAt: DateTime! updatedAt: DateTime! cancelledAt: DateTime cancelReason: OrderCancelReason
  displayFinancialStatus: OrderDisplayFinancialStatus displayFulfillmentStatus: OrderDisplayFulfillmentStatus!
  totalPriceSet: MoneyBag! customer: Customer tags: [String!]! note: String
  lineItems(first: Int, after: String, last: Int, before: String): LineItemConnection!
}

type ProductEdge { cursor: String! node: Product! }
type ProductConnection { edges: [ProductEdge!]! nodes: [Product!]! pageInfo: PageInfo! }
type ProductVariantEdge { cursor: String! node: ProductVariant! }
type ProductVariantConnection { edges: [ProductVariantEdge!]! nodes: [ProductVariant!]! pageInfo: PageInfo! }
type OrderEdge { cursor: String! node: Order! }
type OrderConnection { edges: [OrderEdge!]! nodes: [Order!]! pageInfo: PageInfo! }
type CustomerEdge { cursor: String! node: Customer! }
type CustomerConnection { edges: [CustomerEdge!]! nodes: [Customer!]! pageInfo: PageInfo! }
type LineItemEdge { cursor: String! node: LineItem! }
type LineItemConnection { edges: [LineItemEdge!]! nodes: [LineItem!]! pageInfo: PageInfo! }

type UserError { field: [String!] message: String! }
type OrderCancelUserError { field: [String!] message: String! code: String }
type Job { id: ID! done: Boolean! }

input ProductCreateInput { title: String! descriptionHtml: String handle: String vendor: String productType: String status: ProductStatus tags: [String!] }
input ProductUpdateInput { id: ID! title: String descriptionHtml: String handle: String vendor: String productType: String status: ProductStatus tags: [String!] }
input ProductDeleteInput { id: ID! }
input ProductVariantsBulkInput { id: ID! price: Money sku: String inventoryQuantity: Int }

type ProductCreatePayload { product: Product userErrors: [UserError!]! }
type ProductUpdatePayload { product: Product userErrors: [UserError!]! }
type ProductDeletePayload { deletedProductId: ID userErrors: [UserError!]! }
type ProductVariantsBulkUpdatePayload { product: Product productVariants: [ProductVariant!] userErrors: [UserError!]! }
type TagsAddPayload { node: Node userErrors: [UserError!]! }
type TagsRemovePayload { node: Node userErrors: [UserError!]! }
type OrderCancelPayload { job: Job orderCancelUserErrors: [OrderCancelUserError!]! }

type Query {
  shop: Shop!
  node(id: ID!): Node
  product(id: ID!): Product
  products(first: Int, after: String, last: Int, before: String, query: String, sortKey: ProductSortKeys, reverse: Boolean): ProductConnection!
  order(id: ID!): Order
  orders(first: Int, after: String, last: Int, before: String, query: String, sortKey: OrderSortKeys, reverse: Boolean): OrderConnection!
  customer(id: ID!): Customer
  customers(first: Int, after: String, last: Int, before: String, query: String, sortKey: CustomerSortKeys, reverse: Boolean): CustomerConnection!
}

type Mutation {
  productCreate(product: ProductCreateInput!): ProductCreatePayload
  productUpdate(product: ProductUpdateInput!): ProductUpdatePayload
  productDelete(input: ProductDeleteInput!): ProductDeletePayload
  productVariantsBulkUpdate(productId: ID!, variants: [ProductVariantsBulkInput!]!): ProductVariantsBulkUpdatePayload
  tagsAdd(id: ID!, tags: [String!]!): TagsAddPayload
  tagsRemove(id: ID!, tags: [String!]!): TagsRemovePayload
  orderCancel(orderId: ID!, reason: OrderCancelReason!, refund: Boolean!, restock: Boolean!, notifyCustomer: Boolean, staffNote: String): OrderCancelPayload
}
`;

const SCHEMA = buildSchema(SDL);
const SHOP_DOMAIN = "harbor-coffee.myshopify.com";
const API_VERSIONS = /^20\d\d-(01|04|07|10)$|^unstable$/;

// ---------- helpers ----------

const gid = (type: string, n: number) => `gid://shopify/${type}/${n}`;
const parseGid = (id: string) => /^gid:\/\/shopify\/(\w+)\/(\d+)$/.exec(String(id));
const numOf = (id: string) => Number(parseGid(id)?.[2]);
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const money = (cents: number) => ({ amount: (cents / 100).toFixed(2), currencyCode: "USD" });
const bag = (cents: number) => ({ shopMoney: money(cents), presentmentMoney: money(cents) });
const userError = (field: string[] | null, message: string) => ({ field, message });
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const cursorOf = (id: string) => Buffer.from(JSON.stringify({ last_id: numOf(id) })).toString("base64");
function idFromCursor(cur: string) {
  try {
    return Number(JSON.parse(Buffer.from(cur, "base64").toString()).last_id);
  } catch {
    return Number.NaN;
  }
}

class ShopifyError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

/** Relay connection with Shopify's rules: first or last is required, at most 250. */
function connection(rows: Obj[], args: Obj, view: (r: Obj) => Obj) {
  if (args.first == null && args.last == null) throw new ShopifyError("you must provide one of first or last", "BAD_REQUEST");
  const n = args.first ?? args.last;
  if (n > 250) throw new ShopifyError(`The requested page size of ${n} exceeds the maximum of 250.`, "BAD_REQUEST");
  let list = rows;
  if (args.after) list = list.slice(list.findIndex((r) => numOf(r.id) === idFromCursor(args.after)) + 1);
  if (args.before) list = list.slice(0, Math.max(0, list.findIndex((r) => numOf(r.id) === idFromCursor(args.before))));
  const page = args.first != null ? list.slice(0, n) : list.slice(Math.max(0, list.length - n));
  const nodes = page.map(view);
  return {
    edges: page.map((r, i) => ({ cursor: cursorOf(r.id), node: nodes[i] })),
    nodes,
    pageInfo: { hasNextPage: args.first != null ? list.length > n : !!args.before, hasPreviousPage: args.last != null ? list.length > n : !!args.after, startCursor: page[0] ? cursorOf(page[0].id) : null, endCursor: page.length ? cursorOf(page[page.length - 1].id) : null },
  };
}

/** Shopify search syntax: `title:coffee* status:active -tag:sale created_at:>2026-01-01 free words`. */
function search(rows: Obj[], query: string | undefined, fields: Record<string, (r: Obj) => Json>, text: (r: Obj) => string) {
  if (!query) return rows;
  const terms = query.match(/-?\w+:(?:"[^"]*"|\S+)|"[^"]*"|\S+/g) ?? [];
  // shortcut: terms are ANDed; Shopify's OR and parenthesised groups are not parsed.
  return rows.filter((r) =>
    terms.every((t) => {
      if (t === "AND") return true;
      const neg = t.startsWith("-");
      const m = /^-?(\w+):(.*)$/.exec(t);
      if (!m || !fields[m[1]]) return text(r).toLowerCase().includes(t.replace(/^-|"/g, "").toLowerCase()) !== neg;
      let want = m[2].replace(/"/g, "").toLowerCase();
      const op = /^(>=|<=|>|<)/.exec(want)?.[0];
      if (op) want = want.slice(op.length);
      const values = [fields[m[1]](r)].flat().map((v) => String(v ?? "").toLowerCase());
      const hit = op ? values.some((v) => (op === ">" ? v > want : op === "<" ? v < want : op === ">=" ? v >= want : v <= want)) : want.endsWith("*") ? values.some((v) => v.startsWith(want.slice(0, -1))) : values.includes(want);
      return hit !== neg;
    }),
  );
}

function sortRows(rows: Obj[], key: string | undefined, reverse: boolean, getters: Record<string, (r: Obj) => Json>) {
  const get = getters[key ?? "ID"] ?? getters.ID;
  const sorted = [...rows].sort((a, b) => {
    const x = get(a);
    const y = get(b);
    return x === y ? numOf(a.id) - numOf(b.id) : x < y ? -1 : 1;
  });
  return reverse ? sorted.reverse() : sorted;
}

// ---------- query cost ----------

/** Shopify's calculated cost: 1 per object, connections 2 plus first/last times their selection, mutations 10. */
function queryCost(doc: DocumentNode, variables: Obj): number {
  const fragments: Record<string, SelectionSetNode> = {};
  for (const d of doc.definitions) if (d.kind === Kind.FRAGMENT_DEFINITION) fragments[d.name.value] = d.selectionSet;
  const walk = (set: SelectionSetNode | undefined): number => {
    if (!set) return 0;
    let cost = 0;
    for (const sel of set.selections) {
      if (sel.kind === Kind.FRAGMENT_SPREAD) cost += walk(fragments[sel.name.value]);
      else if (sel.kind === Kind.INLINE_FRAGMENT) cost += walk(sel.selectionSet);
      else if (sel.selectionSet) {
        const size = sel.arguments?.find((a) => a.name.value === "first" || a.name.value === "last")?.value;
        const n = !size ? 0 : size.kind === Kind.VARIABLE ? Number(variables[size.name.value] ?? 1) : size.kind === Kind.INT ? Number(size.value) : 1;
        cost += size ? 2 + n * walk(sel.selectionSet) : 1 + walk(sel.selectionSet);
      }
    }
    return cost;
  };
  let total = 0;
  for (const d of doc.definitions) if (d.kind === Kind.OPERATION_DEFINITION) total += (d.operation === "mutation" ? 10 : 0) + walk(d.selectionSet);
  return Math.max(total, 1);
}

// Leaky bucket per simulator, in wall time: 2000 points, restoring 100 a second (Shopify's standard plan).
const buckets = new WeakMap<Sim, { level: number; at: number }>();
function takeFromBucket(sim: Sim, cost: number) {
  const b = buckets.get(sim) ?? { level: 2000, at: Date.now() };
  b.level = Math.min(2000, b.level + ((Date.now() - b.at) / 1000) * 100);
  b.at = Date.now();
  const ok = cost <= b.level;
  if (ok) b.level -= cost;
  buckets.set(sim, b);
  return { ok, status: { maximumAvailable: 2000, currentlyAvailable: Math.floor(b.level), restoreRate: 100 } };
}

// ---------- views ----------

function views(sim: Sim) {
  const table = (t: string) => Object.values(sim.table(t));
  const variantsOf = (p: Obj) => table("variants").filter((v) => v.product === p.id);
  const ordersOf = (c: Obj) => table("orders").filter((o) => o.customer === c.id);
  const variant = (v: Obj): Obj => ({ __typename: "ProductVariant", id: v.id, title: v.title, sku: v.sku ?? null, price: (v.price / 100).toFixed(2), inventoryQuantity: v.inventory, product: () => product(sim.get("products", v.product)) });
  const product = (p: Obj): Obj => ({
    __typename: "Product",
    id: p.id,
    title: p.title,
    handle: p.handle,
    descriptionHtml: p.descriptionHtml ?? "",
    vendor: p.vendor,
    productType: p.productType ?? "",
    status: p.status,
    tags: [...p.tags].sort(),
    totalInventory: variantsOf(p).reduce((s, v) => s + v.inventory, 0),
    createdAt: iso(p.created),
    updatedAt: iso(p.updated),
    variants: (args: Obj) => connection(variantsOf(p), args, variant),
  });
  const customer = (c: Obj): Obj => ({
    __typename: "Customer",
    id: c.id,
    displayName: `${c.firstName} ${c.lastName}`,
    firstName: c.firstName,
    lastName: c.lastName,
    email: c.email,
    tags: [...c.tags].sort(),
    numberOfOrders: String(ordersOf(c).length),
    amountSpent: money(ordersOf(c).filter((o) => !o.cancelledAt).reduce((s, o) => s + o.total, 0)),
    createdAt: iso(c.created),
    updatedAt: iso(c.updated),
    orders: (args: Obj) => connection(ordersOf(c), args, order),
  });
  const lineItem = (l: Obj): Obj => ({ id: l.id, title: l.title, quantity: l.quantity, sku: l.sku ?? null, originalUnitPriceSet: bag(l.price), variant: () => (l.variant && sim.get("variants", l.variant) ? variant(sim.get("variants", l.variant)) : null) });
  const order = (o: Obj): Obj => ({
    __typename: "Order",
    id: o.id,
    name: o.name,
    email: o.email,
    createdAt: iso(o.created),
    updatedAt: iso(o.updated),
    cancelledAt: o.cancelledAt ? iso(o.cancelledAt) : null,
    cancelReason: o.cancelReason ?? null,
    displayFinancialStatus: o.financial,
    displayFulfillmentStatus: o.fulfillment,
    totalPriceSet: bag(o.total),
    customer: () => (o.customer ? customer(sim.get("customers", o.customer)) : null),
    tags: [...o.tags].sort(),
    note: o.note ?? null,
    lineItems: (args: Obj) => connection(o.lines.map((l: Obj, i: number) => ({ ...l, id: gid("LineItem", numOf(o.id) * 10 + i) })), args, lineItem),
  });
  return { product, variant, customer, order, table };
}

// ---------- resolvers ----------

function webhook(sim: Sim, topic: string, payload: Obj) {
  const headers = (raw: string) => ({
    "x-shopify-topic": topic,
    "x-shopify-hmac-sha256": createHmac("sha256", SHOPIFY_WEBHOOK_SECRET).update(raw).digest("base64"),
    "x-shopify-shop-domain": SHOP_DOMAIN,
    "x-shopify-api-version": "2026-10",
    "x-shopify-webhook-id": createHash("sha1").update(`${sim.seed}:wh:${sim.next("wh")}`).digest("hex").slice(0, 32),
  });
  sim.emit(topic, payload, sim.forwards.map((url) => ({ url, headers })));
}

const TABLE_OF: Record<string, string> = { Product: "products", ProductVariant: "variants", Order: "orders", Customer: "customers" };

function rootValue(sim: Sim) {
  const v = views(sim);
  const nextId = (type: string) => gid(type, 8_000_000_000 + sim.next(`shopify:${type}`) * 7919);
  const byNum: (r: Obj) => Json = (r) => numOf(r.id);
  const productGetters: Record<string, (r: Obj) => Json> = { ID: byNum, TITLE: (r) => r.title.toLowerCase(), CREATED_AT: (r) => r.created, UPDATED_AT: (r) => r.updated, VENDOR: (r) => r.vendor, PRODUCT_TYPE: (r) => r.productType ?? "", INVENTORY_TOTAL: (r) => v.product(r).totalInventory };
  const orderGetters: Record<string, (r: Obj) => Json> = { ID: byNum, CREATED_AT: (r) => r.created, UPDATED_AT: (r) => r.updated, TOTAL_PRICE: (r) => r.total };
  const customerGetters: Record<string, (r: Obj) => Json> = { ID: byNum, NAME: (r) => `${r.lastName} ${r.firstName}`.toLowerCase(), CREATED_AT: (r) => r.created, UPDATED_AT: (r) => r.updated };
  const rowOf = (id: string, types = Object.keys(TABLE_OF)) => {
    const m = parseGid(id);
    if (!m) throw new ShopifyError(`Invalid global id '${id}'`, "BAD_REQUEST");
    return types.includes(m[1]) ? { type: m[1], row: sim.get(TABLE_OF[m[1]], id) } : { type: m[1], row: undefined };
  };
  const nodeOf = (id: string): Obj | null => {
    const { type, row } = rowOf(id);
    if (!row) return null;
    return type === "Product" ? v.product(row) : type === "ProductVariant" ? v.variant(row) : type === "Order" ? v.order(row) : v.customer(row);
  };
  const handleFor = (wanted: string, self?: string) => {
    const root = slug(wanted) || "product";
    let h = root;
    for (let n = 1; v.table("products").some((p) => p.handle === h && p.id !== self); n++) h = `${root}-${n}`;
    return h;
  };
  const one = (table: string, view: (r: Obj) => Obj) => ({ id }: Obj) => {
    const row = sim.get(table, id);
    return row ? view(row) : null;
  };
  const retag = (id: string, change: (tags: string[]) => string[]) => {
    const { row } = rowOf(id, ["Product", "Order", "Customer"]);
    if (!row) return { node: null, userErrors: [userError(["id"], "Resource does not exist")] };
    row.tags = change(row.tags);
    row.updated = sim.clock;
    return { node: nodeOf(id), userErrors: [] };
  };
  return {
    shop: () => ({ __typename: "Shop", id: "gid://shopify/Shop/7777777", name: "Harbor Coffee", email: "owner@harbor.example", myshopifyDomain: SHOP_DOMAIN, currencyCode: "USD", plan: { displayName: "Basic", partnerDevelopment: true, shopifyPlus: false } }),
    node: ({ id }: Obj) => nodeOf(id),
    product: one("products", v.product),
    order: one("orders", v.order),
    customer: one("customers", v.customer),
    products: (a: Obj) => {
      const fields = { title: (r: Obj) => r.title, status: (r: Obj) => r.status, tag: (r: Obj) => r.tags, vendor: (r: Obj) => r.vendor, product_type: (r: Obj) => r.productType, handle: (r: Obj) => r.handle, sku: (r: Obj) => v.table("variants").filter((x) => x.product === r.id).map((x) => x.sku), created_at: (r: Obj) => iso(r.created) };
      return connection(sortRows(search(v.table("products"), a.query, fields, (r) => `${r.title} ${r.vendor} ${r.productType} ${r.tags.join(" ")}`), a.sortKey, !!a.reverse, productGetters), a, v.product);
    },
    orders: (a: Obj) => {
      const fields = { financial_status: (r: Obj) => r.financial, fulfillment_status: (r: Obj) => r.fulfillment, email: (r: Obj) => r.email, name: (r: Obj) => r.name, tag: (r: Obj) => r.tags, status: (r: Obj) => (r.cancelledAt ? "cancelled" : "open"), created_at: (r: Obj) => iso(r.created) };
      return connection(sortRows(search(v.table("orders"), a.query, fields, (r) => `${r.name} ${r.email}`), a.sortKey, !!a.reverse, orderGetters), a, v.order);
    },
    customers: (a: Obj) => {
      const fields = { email: (r: Obj) => r.email, tag: (r: Obj) => r.tags, first_name: (r: Obj) => r.firstName, last_name: (r: Obj) => r.lastName };
      return connection(sortRows(search(v.table("customers"), a.query, fields, (r) => `${r.firstName} ${r.lastName} ${r.email}`), a.sortKey, !!a.reverse, customerGetters), a, v.customer);
    },

    productCreate: ({ product: input }: Obj) => {
      if (!String(input.title ?? "").trim()) return { product: null, userErrors: [userError(["title"], "Title can't be blank")] };
      if (String(input.title).length > 255) return { product: null, userErrors: [userError(["title"], "Title is too long (maximum is 255 characters)")] };
      const p = sim.put("products", { id: nextId("Product"), title: input.title, handle: handleFor(input.handle ?? input.title), descriptionHtml: input.descriptionHtml, vendor: input.vendor ?? "Harbor Coffee", productType: input.productType ?? "", status: input.status ?? "ACTIVE", tags: input.tags ?? [], created: sim.clock, updated: sim.clock });
      // Every product starts with one default variant, as on Shopify.
      sim.put("variants", { id: nextId("ProductVariant"), product: p.id, title: "Default Title", sku: null, price: 0, inventory: 0 });
      webhook(sim, "products/create", { admin_graphql_api_id: p.id, title: p.title, handle: p.handle, status: p.status.toLowerCase() });
      return { product: v.product(p), userErrors: [] };
    },
    productUpdate: ({ product: input }: Obj) => {
      const p = sim.get("products", input.id);
      if (!p) return { product: null, userErrors: [userError(["id"], "Product does not exist")] };
      if (input.title !== undefined && !String(input.title ?? "").trim()) return { product: null, userErrors: [userError(["title"], "Title can't be blank")] };
      for (const k of ["title", "descriptionHtml", "vendor", "productType", "status", "tags"]) if (input[k] != null) p[k] = input[k];
      if (input.handle) p.handle = handleFor(input.handle, p.id);
      p.updated = sim.clock;
      webhook(sim, "products/update", { admin_graphql_api_id: p.id, title: p.title, handle: p.handle, status: p.status.toLowerCase() });
      return { product: v.product(p), userErrors: [] };
    },
    productDelete: ({ input }: Obj) => {
      const p = sim.get("products", input.id);
      if (!p) return { deletedProductId: null, userErrors: [userError(["id"], "Product does not exist")] };
      delete sim.table("products")[p.id];
      for (const x of v.table("variants")) if (x.product === p.id) delete sim.table("variants")[x.id];
      webhook(sim, "products/delete", { id: numOf(p.id) });
      return { deletedProductId: p.id, userErrors: [] };
    },
    productVariantsBulkUpdate: ({ productId, variants }: Obj) => {
      const p = sim.get("products", productId);
      if (!p) return { product: null, productVariants: null, userErrors: [userError(["productId"], "Product does not exist")] };
      const errors = variants.flatMap((input: Obj, i: number) => {
        const row = sim.get("variants", input.id);
        if (!row || row.product !== p.id) return [userError(["variants", String(i), "id"], "Product variant does not exist")];
        if (input.price != null && !(Number(input.price) >= 0)) return [userError(["variants", String(i), "price"], "Price must be greater than or equal to 0")];
        return [];
      });
      if (errors.length) return { product: null, productVariants: null, userErrors: errors };
      const rows = variants.map((input: Obj) => {
        const row = sim.get("variants", input.id);
        if (input.price != null) row.price = Math.round(Number(input.price) * 100);
        if (input.sku !== undefined) row.sku = input.sku;
        if (input.inventoryQuantity != null) row.inventory = input.inventoryQuantity;
        return row;
      });
      p.updated = sim.clock;
      webhook(sim, "products/update", { admin_graphql_api_id: p.id, title: p.title });
      return { product: v.product(p), productVariants: rows.map(v.variant), userErrors: [] };
    },
    tagsAdd: ({ id, tags }: Obj) => retag(id, (old) => [...new Set([...old, ...tags.map((t: string) => t.trim()).filter(Boolean)])]),
    tagsRemove: ({ id, tags }: Obj) => retag(id, (old) => old.filter((t) => !tags.includes(t))),
    orderCancel: ({ orderId, reason, refund, restock, staffNote }: Obj) => {
      const o = sim.get("orders", orderId);
      const bad = (message: string, code: string) => ({ job: null, orderCancelUserErrors: [{ field: ["orderId"], message, code }] });
      if (!o) return bad("Order does not exist", "NOT_FOUND");
      if (o.cancelledAt) return bad("Cannot cancel an order that has already been canceled", "INVALID");
      if (o.fulfillment === "FULFILLED") return bad("Cannot cancel a fulfilled order", "INVALID");
      o.cancelledAt = sim.clock;
      o.cancelReason = reason;
      if (refund && o.financial === "PAID") o.financial = "REFUNDED";
      else if (o.financial === "AUTHORIZED" || o.financial === "PENDING") o.financial = "VOIDED";
      if (restock) for (const l of o.lines) if (l.variant && sim.get("variants", l.variant)) sim.get("variants", l.variant).inventory += l.quantity;
      if (staffNote) o.note = staffNote;
      o.updated = sim.clock;
      webhook(sim, "orders/cancelled", { admin_graphql_api_id: o.id, name: o.name, cancel_reason: String(reason).toLowerCase(), financial_status: String(o.financial).toLowerCase() });
      return { job: { id: gid("Job", sim.next("job")), done: true }, orderCancelUserErrors: [] };
    },
  };
}

// ---------- HTTP ----------

async function execute(req: Req, sim: Sim): Promise<Res> {
  const body = req.body ?? {};
  if (typeof body.query !== "string") return { status: 400, body: { errors: { query: "Required parameter missing or invalid" } } };
  let doc: DocumentNode;
  try {
    doc = parse(body.query);
  } catch (e) {
    return { status: 200, body: { errors: [{ message: (e as Error).message, extensions: { code: "PARSE_ERROR" } }] } };
  }
  const problems = validate(SCHEMA, doc);
  if (problems.length) return { status: 200, body: { errors: problems.map((p) => ({ message: p.message, locations: p.locations, extensions: { code: "GRAPHQL_VALIDATION_FAILED" } })) } };
  const variables = body.variables ?? {};
  const requested = queryCost(doc, variables);
  if (requested > 1000) return { status: 200, body: { errors: [{ message: `Query cost is ${requested}, which exceeds the single query max cost limit (1000).`, extensions: { code: "MAX_COST_EXCEEDED", cost: requested, maxCost: 1000 } }] } };
  const bucket = takeFromBucket(sim, requested);
  const cost = { requestedQueryCost: requested, actualQueryCost: bucket.ok ? requested : null, throttleStatus: bucket.status };
  if (!bucket.ok) return { status: 200, body: { errors: [{ message: "Throttled", extensions: { code: "THROTTLED", documentation: "https://shopify.dev/api/usage/rate-limits" } }], extensions: { cost } } };
  const result = await graphql({ schema: SCHEMA, source: body.query, rootValue: rootValue(sim), variableValues: variables, operationName: body.operationName });
  const errors = result.errors?.map((e) => ({ message: e.message, locations: e.locations, path: e.path, extensions: { code: e.originalError instanceof ShopifyError ? e.originalError.code : "INTERNAL_SERVER_ERROR" } }));
  return { status: 200, body: { ...(result.data !== undefined ? { data: result.data } : {}), ...(errors ? { errors } : {}), extensions: { cost } } };
}

const routes: Route<{ req: Req; sim: Sim }>[] = [["POST", "/admin/api/:version/graphql.json", (c, p) => (API_VERSIONS.test(p.version) ? execute(c.req, c.sim) : { status: 404, body: { errors: "Not Found" } })]];

// ---------- scenarios ----------

function seed(sim: Sim) {
  const id = (type: string) => gid(type, 8_000_000_000 + sim.next(`shopify:${type}`) * 7919);
  const step = () => (sim.clock += 3_600_000);
  const product = (title: string, type: string, tags: string[], variants: [string, string, number, number][], status = "ACTIVE") => {
    step();
    const p = sim.put("products", { id: id("Product"), title, handle: slug(title), descriptionHtml: `<p>${title}</p>`, vendor: "Harbor Coffee", productType: type, status, tags, created: sim.clock, updated: sim.clock });
    return variants.map(([vt, sku, price, inventory]) => sim.put("variants", { id: id("ProductVariant"), product: p.id, title: vt, sku, price, inventory }));
  };
  const blend = product("House Blend", "Coffee", ["bestseller", "coffee"], [["340g", "HB-340", 1800, 42], ["1kg", "HB-1000", 4600, 7]]);
  const decaf = product("Swiss Water Decaf", "Coffee", ["coffee", "decaf"], [["340g", "DC-340", 1750, 0]]);
  const mug = product("Harbor Mug", "Merch", ["merch"], [["Default Title", "MUG-1", 900, 120]]);
  product("Winter Reserve", "Coffee", ["coffee", "seasonal"], [["340g", "WR-340", 2400, 30]], "DRAFT");
  const customer = (firstName: string, lastName: string, email: string, tags: string[]) => {
    step();
    return sim.put("customers", { id: id("Customer"), firstName, lastName, email, tags, created: sim.clock, updated: sim.clock });
  };
  const ada = customer("Ada", "Park", "ada@harbor.example", ["wholesale"]);
  const ben = customer("Ben", "Ortiz", "ben@harbor.example", []);
  let n = 1000;
  const order = (c: Obj, lines: [Obj, number][], financial: string, fulfillment: string) => {
    step();
    const ls = lines.map(([vr, quantity]) => ({ title: `${sim.get("products", vr.product).title}${vr.title === "Default Title" ? "" : ` - ${vr.title}`}`, quantity, sku: vr.sku, price: vr.price, variant: vr.id }));
    return sim.put("orders", { id: id("Order"), name: `#${++n}`, email: c.email, customer: c.id, lines: ls, total: ls.reduce((s, l) => s + l.price * l.quantity, 0), financial, fulfillment, tags: [], created: sim.clock, updated: sim.clock });
  };
  order(ada, [[blend[1], 2], [mug[0], 2]], "PAID", "FULFILLED");
  order(ben, [[blend[0], 1]], "PAID", "UNFULFILLED");
  order(ben, [[decaf[0], 1]], "PENDING", "UNFULFILLED");
}

export const shopify: Vendor = {
  name: "shopify",
  title: "Shopify",
  defaultPort: 4029,
  connect: (url) => `createAdminApiClient({ storeDomain: "${SHOP_DOMAIN}", apiVersion: "2026-10", accessToken: "shpat_x", customFetchApi: (u, init) => fetch(u.replace("https://${SHOP_DOMAIN}", "${url}"), init) })`,
  parseBody(raw) {
    return raw ? JSON.parse(raw) : {};
  },
  async handle(req, sim) {
    if (!/^shp(at|ca|pa|ss)_\w+$/.test(String(req.headers["x-shopify-access-token"] ?? ""))) return { status: 401, body: { errors: "[API] Invalid API key or access token (unrecognized login or wrong password)" } };
    return (await dispatch(routes, req.method, req.path, { req, sim })) ?? { status: 404, body: { errors: "Not Found" } };
  },
  pageParam: { name: "first", default: 50 },
  rateLimit: { requests: 40, perMs: 1000, status: 429, note: "a request ceiling on top of the GraphQL cost bucket (2000 points, 100 a second), which always applies" },
  rejected(status) {
    if (status === 401) return { status, body: { errors: "[API] Invalid API key or access token (unrecognized login or wrong password)" } };
    if (status === 429) return { status, body: { errors: "Exceeded 2 calls per second for api client. Reduce request rates to resume uninterrupted service." }, headers: { "retry-after": "2.0" } };
    return { status, body: { errors: "Internal Server Error" } };
  },
  scenarios: {
    empty: { description: "A new store with no products, customers or orders.", load() {} },
    store: {
      description: "Harbor Coffee's Shopify store: 4 products (one draft, one out of stock) with 5 variants, 2 customers, and 3 orders (fulfilled; paid and unfulfilled; pending).",
      load: seed,
    },
  },
};
