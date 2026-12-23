// The Kalshi simulator, driven only through kalshi-typescript (Kalshi's own SDK). No real exchange is involved.
import { generateKeyPairSync } from "node:crypto";
import { Configuration, MarketApi, OrdersApi, PortfolioApi } from "kalshi-typescript";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KALSHI_DEMO_KEY_ID, KALSHI_DEMO_PRIVATE_KEY_PEM, kalshi as vendor } from "../src/sims/kalshi.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let markets: MarketApi;
let ordersApi: OrdersApi;
let portfolio: PortfolioApi;
const sim = () => env.sim("kalshi");
const T45 = "KXHIGHNY-26JAN02-T45";
const FED = "KXFEDDECISION-26JAN-C25";

beforeAll(async () => {
  env = await boot([vendor], { kalshi: "markets" });
  const config = new Configuration({ apiKey: KALSHI_DEMO_KEY_ID, privateKeyPem: KALSHI_DEMO_PRIVATE_KEY_PEM, basePath: `${sim().baseUrl}/trade-api/v2` });
  markets = new MarketApi(config);
  ordersApi = new OrdersApi(config);
  portfolio = new PortfolioApi(config);
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("markets");
});

async function err(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as { response?: { status: number; data: { error: { code: string } } } };
  return `${e.response?.status} ${e.response?.data?.error?.code}`;
}

const order = (side: "bid" | "ask", count: number, price: string, extra: Record<string, unknown> = {}) =>
  ordersApi.createOrderV2({ ticker: T45, side, count: String(count), price, time_in_force: "good_till_canceled", self_trade_prevention_type: "taker_at_cross", ...extra } as never);

describe("market data", () => {
  it("lists markets and shows the order book from both sides", async () => {
    const byStatus = async (status: string) => (await markets.getMarkets(100, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, status as never)).data.markets.map((m) => m.ticker).sort();
    expect(await byStatus("open")).toEqual([FED, T45]);
    expect(await byStatus("closed")).toEqual([]);
    const m = (await markets.getMarket(T45)).data.market;
    expect([m.yes_bid_dollars, m.yes_ask_dollars, m.no_bid_dollars, m.no_ask_dollars]).toEqual(["0.4000", "0.4300", "0.5700", "0.6000"]);
    const book = (await markets.getMarketOrderbook(T45)).data.orderbook_fp;
    expect(book.yes_dollars).toEqual([["0.3800", "100.00"], ["0.4000", "50.00"]]);
    expect(book.no_dollars).toEqual([["0.5500", "80.00"], ["0.5700", "20.00"]]);
  });
});

describe("trading", () => {
  it("walks the book at resting prices and charges Kalshi's taker fee", async () => {
    const r = (await order("bid", 30, "0.4500")).data;
    expect([r.fill_count, r.remaining_count, r.average_fill_price]).toEqual(["30.00", "0.00", "0.4367"]);
    // 20 at 0.43 (fee 35c) and 10 at 0.45 (fee 18c): $13.10 plus $0.53 in fees.
    expect((await portfolio.getBalance()).data.balance).toBe(50000 - 1310 - 53);
    const pos = (await portfolio.getPositions()).data.market_positions;
    expect(pos.map((p) => [p.ticker, p.position_fp, p.fees_paid_dollars])).toEqual([[T45, "30.00", "0.5300"]]);
    const fills = (await portfolio.getFills()).data.fills;
    expect(fills.map((f) => [f.count_fp, f.yes_price_dollars, f.is_taker])).toEqual([["10.00", "0.4500", true], ["20.00", "0.4300", true]]);
  });

  it("nets a sale against the position and settles the rest when the market resolves", async () => {
    await order("bid", 30, "0.4500");
    // Selling 10 YES at 0.40 hits the 0.40 bid: +$4.00, minus a 17c fee.
    const sold = (await order("ask", 10, "0.4000")).data;
    expect(sold.fill_count).toBe("10.00");
    expect((await portfolio.getBalance()).data.balance).toBe(48637 + 400 - 17);
    expect((await portfolio.getPositions()).data.market_positions[0].position_fp).toBe("20.00");
    await ctl(sim(), "POST", "/clock", { advance: "26h" });
    expect((await markets.getMarket(T45)).data.market.status).toBe("finalized");
    expect((await markets.getMarket(T45)).data.market.result).toBe("yes");
    // 20 winning contracts pay $1 each.
    expect((await portfolio.getBalance()).data.balance).toBe(49020 + 2000);
    const s = (await portfolio.getSettlements()).data.settlements;
    expect(s.map((x) => [x.ticker, x.market_result, x.yes_count_fp, x.revenue])).toEqual([[T45, "yes", "20.00", 2000]]);
    expect(await err(order("bid", 1, "0.5000"))).toBe("400 market_closed");
  });

  it("rests, shows in the book, and cancels a good-till-canceled order", async () => {
    const r = (await order("bid", 10, "0.4100", { client_order_id: "harbor-1" })).data;
    expect(r.remaining_count).toBe("10.00");
    expect((await markets.getMarketOrderbook(T45)).data.orderbook_fp.yes_dollars.at(-1)).toEqual(["0.4100", "10.00"]);
    expect(await err(order("bid", 1, "0.4100", { client_order_id: "harbor-1" }))).toBe("409 order_already_exists");
    const c = (await ordersApi.cancelOrderV2(r.order_id)).data;
    expect(c.reduced_by).toBe("10.00");
    expect((await ordersApi.getOrder(r.order_id)).data.order.status).toBe("canceled");
  });

  it("applies fill-or-kill, post-only, reduce-only, collateral and price checks", async () => {
    const fok = (await order("bid", 1000, "0.4500", { time_in_force: "fill_or_kill" })).data;
    expect([fok.fill_count, fok.remaining_count]).toEqual(["0.00", "0.00"]);
    expect(await err(order("bid", 5, "0.4500", { post_only: true }))).toBe("400 post_only_cross");
    expect(await err(order("ask", 5, "0.4000", { reduce_only: true }))).toBe("400 reduce_only_violation");
    expect(await err(order("bid", 2000, "0.9000"))).toBe("400 insufficient_balance");
    expect(await err(order("bid", 1, "0.455"))).toBe("400 invalid_parameters");
    const ioc = (await order("bid", 50, "0.4300", { time_in_force: "immediate_or_cancel" })).data;
    expect([ioc.fill_count, ioc.remaining_count]).toEqual(["20.00", "0.00"]);
  });
});

describe("auth", () => {
  it("verifies signatures against registered keys", async () => {
    const unsigned = await fetch(`${sim().baseUrl}/trade-api/v2/portfolio/balance`);
    expect(unsigned.status).toBe(401);
    const forged = await fetch(`${sim().baseUrl}/trade-api/v2/portfolio/balance`, { headers: { "kalshi-access-key": KALSHI_DEMO_KEY_ID, "kalshi-access-timestamp": String(Date.now()), "kalshi-access-signature": Buffer.from("not a signature").toString("base64") } });
    expect(forged.status).toBe(401);
    // An RSA key registered through the API then works with the SDK.
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const created = (await ctl(sim(), "GET", "/state")).body.keys;
    expect(Object.keys(created)).toEqual([KALSHI_DEMO_KEY_ID]);
    const demo = new Configuration({ apiKey: KALSHI_DEMO_KEY_ID, privateKeyPem: KALSHI_DEMO_PRIVATE_KEY_PEM, basePath: `${sim().baseUrl}/trade-api/v2` });
    const reg = await new (await import("kalshi-typescript")).ApiKeysApi(demo).createApiKey({ name: "ci", public_key: publicKey.export({ type: "spki", format: "pem" }).toString() } as never);
    const rsa = new PortfolioApi(new Configuration({ apiKey: (reg.data as { api_key_id: string }).api_key_id, privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), basePath: `${sim().baseUrl}/trade-api/v2` }));
    expect((await rsa.getBalance()).data.balance).toBe(50000);
  });
});
