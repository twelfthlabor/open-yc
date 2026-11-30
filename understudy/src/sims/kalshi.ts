// A local, stateful stand-in for Kalshi's Trade API (v2), written from Kalshi's public reference.
// Nothing here touches a real exchange or real money. It has an order book per market with
// price-time matching (fills at the resting price), Kalshi's YES/NO netting, the taker fee
// formula, collateral checks, fill-or-kill / immediate-or-cancel / good-till-canceled, post-only,
// reduce-only and self-trade prevention, and markets that close and settle as the simulated clock
// advances. Requests are authenticated as on Kalshi: a signature over timestamp + method + path,
// checked against a registered Ed25519 or RSA public key.
import { constants, createHash, createPrivateKey, createPublicKey, verify } from "node:crypto";
import { dispatch, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

type C = { req: Req; sim: Sim; b: Json; q: URLSearchParams; user?: string };
type Obj = Record<string, Json>;
type Side = "bid" | "ask";

// A test-only Ed25519 key derived from a fixed seed. Only the simulator trusts it.
const DEMO_SEED = createHash("sha256").update("understudy-kalshi-demo-key").digest();
export const KALSHI_DEMO_KEY_ID = "a952bcbe-ec3b-4b5b-b8f9-11f3c1d1a0e1";
export const KALSHI_DEMO_PRIVATE_KEY_PEM = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), DEMO_SEED]), format: "der", type: "pkcs8" }).export({ format: "pem", type: "pkcs8" }).toString();
const DEMO_PUBLIC_KEY_PEM = createPublicKey(KALSHI_DEMO_PRIVATE_KEY_PEM).export({ format: "pem", type: "spki" }).toString();

const BASE = "/trade-api/v2";
const UNIT = 10_000; // prices and cash are kept in 1/10000 of a dollar
const ME = "usr_understudy";
const HOUSE = "usr_market_maker";
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const dollars = (units: number) => (units / UNIT).toFixed(4);
const fp = (n: number) => n.toFixed(2);
const uuid = (sim: Sim, kind: string) => createHash("sha1").update(`${sim.seed}:${kind}:${sim.next(kind)}`).digest("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");
const fail = (status: number, code: string, message: string, details?: string): Res => ({ status, body: { error: { code, message, ...(details ? { details } : {}) } } });

/** Kalshi's taker fee: 0.07 x contracts x P x (1 - P), rounded up to the next cent. */
export const takerFee = (count: number, price: number) => Math.ceil(0.07 * count * (price / UNIT) * (1 - price / UNIT) * 100 - 1e-9) * 100;

// ---------- auth ----------

function authenticate(c: C): Res | undefined {
  const key = String(c.req.headers["kalshi-access-key"] ?? "");
  const sig = String(c.req.headers["kalshi-access-signature"] ?? "");
  const ts = String(c.req.headers["kalshi-access-timestamp"] ?? "");
  if (!key || !sig || !ts) return fail(401, "authentication_error", "Missing KALSHI-ACCESS-KEY, KALSHI-ACCESS-SIGNATURE or KALSHI-ACCESS-TIMESTAMP header.");
  const registered = c.sim.get("keys", key);
  if (!registered) return fail(401, "authentication_error", `API key ${key} is not registered. Use the demo key, or POST /api_keys with your public key.`);
  // shortcut: the timestamp is checked against wall time with a 60-second window; Kalshi doesn't document its exact window.
  if (!/^\d{13}$/.test(ts) || Math.abs(Date.now() - Number(ts)) > 60_000) return fail(401, "authentication_error", "KALSHI-ACCESS-TIMESTAMP is missing, malformed or outside the allowed window.");
  // Kalshi signs the full path (with /trade-api/v2) and leaves out the query string.
  const message = Buffer.from(`${ts}${c.req.method.toUpperCase()}${c.req.path}`);
  const pub = createPublicKey(registered.public_key);
  const signature = Buffer.from(sig, "base64");
  const ok = pub.asymmetricKeyType === "ed25519" ? verify(null, message, pub, signature) : verify("sha256", message, { key: pub, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, signature);
  if (!ok) return fail(401, "authentication_error", "The request signature does not match. Sign timestamp + method + path, without the query string.");
  c.user = registered.user;
  return undefined;
}

// ---------- book ----------

const orders = (sim: Sim) => Object.values(sim.table("orders"));
const resting = (sim: Sim, ticker: string, side: Side) =>
  orders(sim)
    .filter((o) => o.ticker === ticker && o.status === "resting" && o.book_side === side)
    .sort((a, b) => (side === "bid" ? b.price - a.price : a.price - b.price) || a.seq - b.seq);

function bookView(sim: Sim, ticker: string, depth: number) {
  const levels = (side: Side) => {
    const m = new Map<number, number>();
    for (const o of resting(sim, ticker, side)) m.set(o.price, (m.get(o.price) ?? 0) + o.remaining);
    return [...m.entries()];
  };
  // Kalshi shows bids for both outcomes, lowest first: YES bids, and NO bids (a YES ask at p is a NO bid at 1 - p).
  const yes = levels("bid").sort((a, b) => a[0] - b[0]);
  const no = levels("ask").map(([p, n]): [number, number] => [UNIT - p, n]).sort((a, b) => a[0] - b[0]);
  const cut = (xs: [number, number][]) => (depth > 0 ? xs.slice(-depth) : xs).map(([p, n]) => [dollars(p), fp(n)]);
  return { yes_dollars: cut(yes), no_dollars: cut(no) };
}

function marketOut(sim: Sim, m: Obj) {
  const bid = resting(sim, m.ticker, "bid")[0];
  const ask = resting(sim, m.ticker, "ask")[0];
  const size = (side: Side, price?: number) => resting(sim, m.ticker, side).filter((o) => o.price === price).reduce((s, o) => s + o.remaining, 0);
  return {
    ticker: m.ticker,
    event_ticker: m.event,
    market_type: "binary",
    title: m.title,
    yes_sub_title: m.yes_sub_title,
    no_sub_title: m.no_sub_title,
    created_time: iso(m.created),
    updated_time: iso(m.updated ?? m.created),
    open_time: iso(m.open),
    close_time: iso(m.close),
    expected_expiration_time: iso(m.expiration),
    latest_expiration_time: iso(m.expiration),
    settlement_timer_seconds: 300,
    status: m.status,
    yes_bid_dollars: dollars(bid?.price ?? 0),
    yes_bid_size_fp: fp(size("bid", bid?.price)),
    yes_ask_dollars: dollars(ask?.price ?? UNIT),
    yes_ask_size_fp: fp(size("ask", ask?.price)),
    no_bid_dollars: dollars(ask ? UNIT - ask.price : 0),
    no_ask_dollars: dollars(bid ? UNIT - bid.price : UNIT),
    last_price_dollars: dollars(m.last ?? 0),
    volume_fp: fp(m.volume),
    open_interest_fp: fp(m.open_interest),
    notional_value_dollars: "1.0000",
    previous_yes_bid_dollars: dollars(0),
    previous_yes_ask_dollars: dollars(UNIT),
    previous_price_dollars: dollars(m.prev_last ?? 0),
    result: m.result_shown ?? "",
    can_close_early: false,
    settlement_bounds_type: "inclusive",
    expiration_value: m.result_shown ? (m.result_shown === "yes" ? m.yes_sub_title : m.no_sub_title) : "",
    rules_primary: m.rules,
    rules_secondary: "",
    exchange_index: 0,
    occurrence_datetime: iso(m.expiration),
    early_close_condition: "This market will close early if the outcome is known before the close time.",
    strike_type: m.strike_type ?? "greater",
    ...(m.floor_strike !== undefined ? { floor_strike: m.floor_strike } : {}),
    price_level_structure: "linear_cent",
    price_ranges: [{ start: "0.0000", end: "1.0000", step: "0.0100" }],
    volume_24h_fp: fp(m.volume_24h ?? 0),
    ...(m.settled ? { settlement_value_dollars: dollars(m.result_shown === "yes" ? UNIT : 0), settlement_ts: iso(m.settled) } : {}),
  };
}

function orderOut(o: Obj) {
  return {
    order_id: o.id,
    user_id: o.user,
    client_order_id: o.client_order_id ?? "",
    ticker: o.ticker,
    side: "yes",
    action: o.book_side === "bid" ? "buy" : "sell",
    outcome_side: "yes",
    book_side: o.book_side,
    type: "limit",
    status: o.status,
    yes_price_dollars: dollars(o.price),
    no_price_dollars: dollars(UNIT - o.price),
    fill_count_fp: fp(o.filled),
    remaining_count_fp: fp(o.remaining),
    initial_count_fp: fp(o.initial),
    taker_fill_cost_dollars: dollars(o.taker_cost),
    maker_fill_cost_dollars: dollars(o.maker_cost),
    taker_fees_dollars: dollars(o.taker_fees),
    maker_fees_dollars: dollars(0),
    expiration_time: o.expiration ? iso(o.expiration) : null,
    created_time: iso(o.created),
    last_update_time: iso(o.updated),
    self_trade_prevention_type: o.stp,
    exchange_index: 0,
  };
}

// ---------- accounts ----------

const account = (sim: Sim, user: string) => sim.get("accounts", user) ?? sim.put("accounts", { id: user, cash: 0 });
const positionOf = (sim: Sim, user: string, ticker: string) => sim.get("positions", `${user}:${ticker}`) ?? sim.put("positions", { id: `${user}:${ticker}`, user, ticker, position: 0, traded: 0, fees: 0, realized: 0, cost: 0, updated: sim.clock });

/** Collateral held by a user's resting orders, in units. */
const locked = (sim: Sim, user: string) => orders(sim).filter((o) => o.user === user && o.status === "resting").reduce((s, o) => s + o.remaining * (o.book_side === "bid" ? o.price : UNIT - o.price), 0);

/**
 * One fill, with YES/NO netting: buying YES at y costs y, selling YES at y costs 1 - y (it buys NO),
 * and each YES and NO pair that results redeems at once for $1.
 */
function settleFill(sim: Sim, user: string, ticker: string, side: Side, count: number, price: number, fee: number) {
  const acct = account(sim, user);
  const pos = positionOf(sim, user, ticker);
  const unit = side === "bid" ? price : UNIT - price;
  const opposite = side === "bid" ? Math.max(0, -pos.position) : Math.max(0, pos.position);
  const paired = Math.min(count, opposite);
  acct.cash += paired * UNIT - count * unit - fee;
  // Average-cost bookkeeping, so realized P&L and exposure stay right after partial closes.
  if (paired) {
    const avg = pos.cost / Math.abs(pos.position);
    pos.realized += paired * (UNIT - unit) - paired * avg;
    pos.cost -= paired * avg;
  }
  pos.cost += (count - paired) * unit;
  pos.position += side === "bid" ? count : -count;
  if (pos.position === 0) pos.cost = 0;
  pos.traded += count * price;
  pos.fees += fee;
  pos.updated = sim.clock;
}

const positionOut = (p: Obj) => ({ ticker: p.ticker, exchange_index: 0, total_traded_dollars: dollars(p.traded), position_fp: fp(p.position), market_exposure_dollars: dollars(Math.round(p.cost)), realized_pnl_dollars: dollars(Math.round(p.realized)), fees_paid_dollars: dollars(p.fees), last_updated_ts: iso(p.updated), netting_enabled: true });
const openInterest = (sim: Sim, ticker: string) => Object.values(sim.table("positions")).filter((p) => p.ticker === ticker && p.position > 0).reduce((s, p) => s + p.position, 0);

// ---------- matching ----------

function newOrder(sim: Sim, user: string, ticker: string, b: Obj, side: Side, price: number, count: number, tif: string, status: string): Obj {
  return { id: uuid(sim, "order"), seq: sim.next("order_seq"), user, ticker, client_order_id: b.client_order_id, book_side: side, price, initial: count, remaining: status === "resting" ? count : 0, filled: 0, taker_cost: 0, maker_cost: 0, taker_fees: 0, tif, stp: b.self_trade_prevention_type ?? "taker_at_cross", expiration: b.expiration_time ? Number(b.expiration_time) * 1000 : null, status, created: sim.clock, updated: sim.clock };
}

function place(c: C, b: Obj): { order: Obj; fills: Obj[] } | Res {
  const sim = c.sim;
  const user = c.user!;
  const m = sim.get("markets", b.ticker);
  if (!m) return fail(404, "market_not_found", `Market ${b.ticker} not found.`);
  if (m.status !== "active") return fail(400, "market_closed", `Market ${m.ticker} is ${m.status}; it is not open for trading.`);
  if (b.side !== "bid" && b.side !== "ask") return fail(400, "invalid_parameters", "side must be bid (buy YES) or ask (sell YES).");
  const count = Number(b.count);
  if (!Number.isInteger(count) || count <= 0) return fail(400, "invalid_parameters", "count must be a positive whole number of contracts.");
  const price = Math.round(Number(b.price) * UNIT);
  if (!/^\d+(\.\d{1,4})?$/.test(String(b.price)) || price < 100 || price > 9900 || price % 100 !== 0) return fail(400, "invalid_parameters", "price must be between 0.0100 and 0.9900 in steps of 0.0100.");
  const tif = b.time_in_force ?? "good_till_canceled";
  if (!["fill_or_kill", "immediate_or_cancel", "good_till_canceled"].includes(tif)) return fail(400, "invalid_parameters", `time_in_force ${tif} is not supported.`);
  if (b.client_order_id && orders(sim).some((o) => o.user === user && o.client_order_id === b.client_order_id)) return fail(409, "order_already_exists", `An order with client_order_id ${b.client_order_id} already exists.`);
  const side: Side = b.side;
  const pos = positionOf(sim, user, m.ticker);
  const closes = side === "bid" ? Math.max(0, -pos.position) : Math.max(0, pos.position);
  let want = count;
  if (b.reduce_only) {
    if (!closes) return fail(400, "reduce_only_violation", "reduce_only order would open or increase a position.");
    want = Math.min(count, closes);
  }
  const contra = resting(sim, m.ticker, side === "bid" ? "ask" : "bid").filter((o) => (side === "bid" ? o.price <= price : o.price >= price));
  if (b.post_only && contra.length) return fail(400, "post_only_cross", "post_only order would cross the book.");
  // Collateral covers the new exposure (not contracts this order closes) plus the worst-case fee.
  const worst = Math.max(0, want - closes) * (side === "bid" ? price : UNIT - price) + takerFee(want, price);
  const available = account(sim, user).cash - locked(sim, user);
  if (worst > available) return fail(400, "insufficient_balance", "Insufficient balance for this order.", `requires $${dollars(worst)}, available $${dollars(available)}`);
  const stpMaker = b.self_trade_prevention_type === "maker";
  if (tif === "fill_or_kill") {
    let depth = 0;
    for (const o of contra) {
      if (o.user === user && !stpMaker) break;
      if (o.user !== user) depth += o.remaining;
    }
    if (depth < want) return { order: sim.put("orders", newOrder(sim, user, m.ticker, b, side, price, want, tif, "canceled")), fills: [] };
  }
  const order = sim.put("orders", newOrder(sim, user, m.ticker, b, side, price, want, tif, "resting"));
  const fills: Obj[] = [];
  let stopped = false;
  for (const maker of contra) {
    if (!order.remaining) break;
    if (maker.user === user) {
      // Self-trade prevention: "maker" cancels the resting order; "taker_at_cross" (the default) cancels the rest of this one.
      if (stpMaker) {
        Object.assign(maker, { status: "canceled", remaining: 0, updated: sim.clock });
        continue;
      }
      stopped = true;
      break;
    }
    const n = Math.min(order.remaining, maker.remaining);
    const fee = takerFee(n, maker.price);
    const trade = uuid(sim, "trade");
    for (const [o, isTaker] of [[order, true], [maker, false]] as const) {
      o.remaining -= n;
      o.filled += n;
      const cost = n * (o.book_side === "bid" ? maker.price : UNIT - maker.price);
      if (isTaker) {
        o.taker_cost += cost;
        o.taker_fees += fee;
      } else o.maker_cost += cost;
      if (!o.remaining) o.status = "executed";
      o.updated = sim.clock;
      settleFill(sim, o.user, m.ticker, o.book_side, n, maker.price, isTaker ? fee : 0);
      if (o.user !== HOUSE) {
        const f = sim.put("fills", { id: `${trade.slice(0, 18)}-${isTaker ? "t" : "m"}`, trade_id: trade, order_id: o.id, user: o.user, ticker: m.ticker, book_side: o.book_side, count: n, price: maker.price, is_taker: isTaker, fee: isTaker ? fee : 0, created: sim.clock, seq: sim.next("fill_seq") });
        if (o.user === user) fills.push(f);
      }
    }
    m.volume += n;
    m.last = maker.price;
    m.updated = sim.clock;
    m.open_interest = openInterest(sim, m.ticker);
  }
  if (order.remaining && (tif !== "good_till_canceled" || stopped)) {
    order.status = order.filled ? "executed" : "canceled";
    order.remaining = 0;
  }
  sim.emit("order.placed", { order_id: order.id, ticker: m.ticker, side, price: dollars(price), filled: order.filled, status: order.status }, []);
  for (const f of fills) sim.emit("fill", { trade_id: f.trade_id, order_id: f.order_id, ticker: f.ticker, count: f.count, yes_price: dollars(f.price) }, []);
  return { order, fills };
}

// ---------- lists ----------

function page<T>(c: C, rows: T[], max = 1000) {
  const limit = Math.min(Number(c.q.get("limit") ?? 100) || 100, max);
  const start = c.q.get("cursor") ? Number(Buffer.from(String(c.q.get("cursor")), "base64url").toString()) || 0 : 0;
  return { rows: rows.slice(start, start + limit), cursor: start + limit < rows.length ? Buffer.from(String(start + limit)).toString("base64url") : "" };
}

function eventOut(sim: Sim, e: Obj, nested: boolean) {
  return { event_ticker: e.id, series_ticker: e.series_ticker, title: e.title, sub_title: e.sub_title, category: e.category, mutually_exclusive: e.mutually_exclusive, collateral_return_type: "", strike_period: "", exchange_index: 0, last_updated_ts: new Date(sim.clock).toISOString(), settlement_sources: e.settlement_sources ?? [], ...(nested ? { markets: Object.values(sim.table("markets")).filter((m) => m.event === e.id).map((m) => marketOut(sim, m)) } : {}) };
}

// ---------- routes ----------

const authed = (fn: (c: C, p: Record<string, string>) => Res) => (c: C, p: Record<string, string>) => authenticate(c) ?? fn(c, p);
const myOrder = (c: C, id: string) => {
  const o = c.sim.get("orders", id);
  return o && o.user === c.user ? o : undefined;
};

const routes: Route<C>[] = [
  ["GET", `${BASE}/exchange/status`, () => ({ status: 200, body: { exchange_active: true, trading_active: true, intra_exchange_transfers_active: true, exchange_index_statuses: [{ description: "Default", exchange_active: true, exchange_index: 0, intra_exchange_transfers_active: true, trading_active: true }] } })],
  [
    "GET",
    `${BASE}/markets`,
    (c) => {
      const statuses: Record<string, string[]> = { unopened: ["initialized"], open: ["active"], closed: ["closed"], settled: ["finalized", "determined"] };
      const wanted = c.q.get("status")?.split(",").flatMap((s) => statuses[s] ?? [s]);
      const tickers = c.q.get("tickers")?.split(",");
      const rows = Object.values(c.sim.table("markets")).filter((m) => (!c.q.get("event_ticker") || m.event === c.q.get("event_ticker")) && (!c.q.get("series_ticker") || m.series === c.q.get("series_ticker")) && (!wanted || wanted.includes(m.status)) && (!tickers || tickers.includes(m.ticker)));
      const { rows: slice, cursor } = page(c, rows);
      return { status: 200, body: { markets: slice.map((m) => marketOut(c.sim, m)), cursor } };
    },
  ],
  [
    "GET",
    `${BASE}/markets/:ticker`,
    (c, p) => {
      const m = c.sim.get("markets", p.ticker);
      return m ? { status: 200, body: { market: marketOut(c.sim, m) } } : fail(404, "market_not_found", `Market ${p.ticker} not found.`);
    },
  ],
  ["GET", `${BASE}/markets/:ticker/orderbook`, (c, p) => (c.sim.get("markets", p.ticker) ? { status: 200, body: { orderbook_fp: bookView(c.sim, p.ticker, Number(c.q.get("depth") ?? 0)) } } : fail(404, "market_not_found", `Market ${p.ticker} not found.`))],
  [
    "GET",
    `${BASE}/events`,
    (c) => {
      const rows = Object.values(c.sim.table("events")).filter((e) => !c.q.get("series_ticker") || e.series_ticker === c.q.get("series_ticker"));
      const { rows: slice, cursor } = page(c, rows, 200);
      return { status: 200, body: { events: slice.map((e) => eventOut(c.sim, e, c.q.get("with_nested_markets") === "true")), milestones: [], cursor } };
    },
  ],
  [
    "GET",
    `${BASE}/events/:event`,
    (c, p) => {
      const e = c.sim.get("events", p.event);
      if (!e) return fail(404, "event_not_found", `Event ${p.event} not found.`);
      return { status: 200, body: { event: eventOut(c.sim, e, false), markets: Object.values(c.sim.table("markets")).filter((m) => m.event === e.id).map((m) => marketOut(c.sim, m)) } };
    },
  ],
  [
    "GET",
    `${BASE}/portfolio/balance`,
    authed((c) => {
      const cash = account(c.sim, c.user!).cash;
      // Positions are marked at the last trade price.
      const value = Object.values(c.sim.table("positions"))
        .filter((p) => p.user === c.user && p.position)
        .reduce((s, p) => {
          const mark = c.sim.get("markets", p.ticker).last ?? UNIT / 2;
          return s + Math.abs(p.position) * (p.position > 0 ? mark : UNIT - mark);
        }, 0);
      return { status: 200, body: { balance: Math.floor(cash / 100), balance_dollars: dollars(cash), portfolio_value: Math.floor(value / 100), updated_ts: Math.floor(c.sim.clock / 1000) } };
    }),
  ],
  [
    "POST",
    `${BASE}/portfolio/events/orders`,
    authed((c) => {
      const r = place(c, c.b ?? {});
      if (!("order" in r)) return r;
      const filled = r.fills.reduce((s, f) => s + f.count, 0);
      const fee = r.fills.reduce((s, f) => s + f.fee, 0);
      const avg = filled ? r.fills.reduce((s, f) => s + f.count * f.price, 0) / filled : 0;
      return { status: 201, body: { order_id: r.order.id, client_order_id: r.order.client_order_id ?? "", fill_count: fp(filled), remaining_count: fp(r.order.remaining), ...(filled ? { average_fill_price: dollars(Math.round(avg)), average_fee_paid: dollars(Math.round(fee / filled)) } : {}), ts_ms: c.sim.clock } };
    }),
  ],
  [
    "DELETE",
    `${BASE}/portfolio/events/orders`,
    authed((c) => {
      const open = orders(c.sim).filter((o) => o.user === c.user && o.status === "resting");
      for (const o of open) Object.assign(o, { remaining: 0, status: "canceled", updated: c.sim.clock });
      return { status: 200, body: { canceled_order_ids: open.map((o) => o.id) } };
    }),
  ],
  [
    "DELETE",
    `${BASE}/portfolio/events/orders/:id`,
    authed((c, p) => {
      const o = myOrder(c, p.id);
      if (!o) return fail(404, "order_not_found", `Order ${p.id} not found.`);
      if (o.status !== "resting") return fail(400, "order_not_cancelable", `Order ${p.id} is ${o.status} and can't be canceled.`);
      const reduced = o.remaining;
      Object.assign(o, { remaining: 0, status: "canceled", updated: c.sim.clock });
      c.sim.emit("order.canceled", { order_id: o.id, reduced_by: reduced }, []);
      return { status: 200, body: { order_id: o.id, client_order_id: o.client_order_id ?? "", reduced_by: fp(reduced), ts_ms: c.sim.clock } };
    }),
  ],
  [
    "POST",
    `${BASE}/portfolio/events/orders/:id/decrease`,
    authed((c, p) => {
      const o = myOrder(c, p.id);
      if (!o) return fail(404, "order_not_found", `Order ${p.id} not found.`);
      if (o.status !== "resting") return fail(400, "order_not_cancelable", `Order ${p.id} is ${o.status}.`);
      const by = c.b?.reduce_by !== undefined ? Number(c.b.reduce_by) : o.remaining - Number(c.b?.reduce_to ?? o.remaining);
      if (!(by > 0)) return fail(400, "invalid_parameters", "reduce_by must be positive, or reduce_to below the remaining count.");
      o.remaining -= Math.min(by, o.remaining);
      if (!o.remaining) o.status = "canceled";
      o.updated = c.sim.clock;
      return { status: 200, body: { order: orderOut(o) } };
    }),
  ],
  [
    "GET",
    `${BASE}/portfolio/orders`,
    authed((c) => {
      const rows = orders(c.sim)
        .filter((o) => o.user === c.user && (!c.q.get("ticker") || o.ticker === c.q.get("ticker")) && (!c.q.get("status") || o.status === c.q.get("status")))
        .sort((a, b) => b.seq - a.seq);
      const { rows: slice, cursor } = page(c, rows);
      return { status: 200, body: { orders: slice.map(orderOut), cursor } };
    }),
  ],
  [
    "GET",
    `${BASE}/portfolio/orders/:id`,
    authed((c, p) => {
      const o = myOrder(c, p.id);
      return o ? { status: 200, body: { order: orderOut(o) } } : fail(404, "order_not_found", `Order ${p.id} not found.`);
    }),
  ],
  [
    "GET",
    `${BASE}/portfolio/positions`,
    authed((c) => {
      const onlyOpen = c.q.get("count_filter") === "position";
      const rows = Object.values(c.sim.table("positions")).filter((p) => p.user === c.user && (!c.q.get("ticker") || p.ticker === c.q.get("ticker")) && (onlyOpen ? p.position !== 0 : p.position !== 0 || p.traded > 0));
      const { rows: slice, cursor } = page(c, rows);
      const byEvent = new Map<string, Obj[]>();
      for (const p of slice) {
        const ev = c.sim.get("markets", p.ticker).event;
        byEvent.set(ev, [...(byEvent.get(ev) ?? []), p]);
      }
      const sum = (ps: Obj[], k: string) => ps.reduce((s, p) => s + p[k], 0);
      const event_positions = [...byEvent].map(([event_ticker, ps]) => ({ event_ticker, total_cost_dollars: dollars(Math.round(sum(ps, "cost"))), event_exposure_dollars: dollars(Math.round(sum(ps, "cost"))), realized_pnl_dollars: dollars(Math.round(sum(ps, "realized"))), fees_paid_dollars: dollars(sum(ps, "fees")) }));
      return { status: 200, body: { market_positions: slice.map(positionOut), event_positions, cursor } };
    }),
  ],
  [
    "GET",
    `${BASE}/portfolio/fills`,
    authed((c) => {
      const rows = Object.values(c.sim.table("fills"))
        .filter((f) => f.user === c.user && (!c.q.get("ticker") || f.ticker === c.q.get("ticker")) && (!c.q.get("order_id") || f.order_id === c.q.get("order_id")))
        .sort((a, b) => b.seq - a.seq);
      const { rows: slice, cursor } = page(c, rows);
      const out = (f: Obj) => ({ fill_id: f.id, exchange_index: 0, trade_id: f.trade_id, order_id: f.order_id, ticker: f.ticker, market_ticker: f.ticker, side: "yes", action: f.book_side === "bid" ? "buy" : "sell", outcome_side: "yes", book_side: f.book_side, count_fp: fp(f.count), yes_price_dollars: dollars(f.price), no_price_dollars: dollars(UNIT - f.price), is_taker: f.is_taker, created_time: iso(f.created), fee_cost: dollars(f.fee), ts: Math.floor(f.created / 1000) });
      return { status: 200, body: { fills: slice.map(out), cursor } };
    }),
  ],
  [
    "GET",
    `${BASE}/portfolio/settlements`,
    authed((c) => {
      const { rows: slice, cursor } = page(c, Object.values(c.sim.table("settlements")).filter((s) => s.user === c.user));
      const out = (s: Obj) => ({ ticker: s.ticker, exchange_index: 0, event_ticker: s.event, market_result: s.result, yes_count_fp: fp(s.yes), yes_total_cost_dollars: dollars(Math.round(s.yes_cost)), no_count_fp: fp(s.no), no_total_cost_dollars: dollars(Math.round(s.no_cost)), revenue: Math.floor(s.revenue / 100), settled_time: iso(s.settled), fee_cost: dollars(s.fees) });
      return { status: 200, body: { settlements: slice.map(out), cursor } };
    }),
  ],
  [
    "POST",
    `${BASE}/api_keys`,
    authed((c) => {
      let type: string | undefined;
      try {
        type = createPublicKey(String(c.b?.public_key ?? "")).asymmetricKeyType;
      } catch {
        return fail(400, "invalid_parameters", "public_key must be a PEM-encoded public key.");
      }
      if (type !== "rsa" && type !== "ed25519") return fail(400, "invalid_parameters", "public_key must be an RSA or Ed25519 key.");
      const id = uuid(c.sim, "key");
      c.sim.put("keys", { id, name: c.b?.name ?? "", public_key: c.b.public_key, user: c.user, created: c.sim.clock });
      return { status: 201, body: { api_key_id: id } };
    }),
  ],
];

// ---------- clock: expiry, close and settlement ----------

function onAdvance(sim: Sim) {
  for (const o of orders(sim)) if (o.status === "resting" && o.expiration && sim.clock >= o.expiration) Object.assign(o, { status: "canceled", remaining: 0, updated: sim.clock });
  for (const m of Object.values(sim.table("markets"))) {
    if (m.status === "active" && sim.clock >= m.close) {
      // Closing cancels every resting order.
      for (const o of orders(sim)) if (o.ticker === m.ticker && o.status === "resting") Object.assign(o, { status: "canceled", remaining: 0, updated: sim.clock });
      m.status = "closed";
      m.updated = sim.clock;
      sim.emit("market.closed", { ticker: m.ticker }, []);
    }
    if (m.status === "closed" && sim.clock >= m.expiration) {
      m.status = "finalized";
      m.result_shown = m.outcome;
      m.settled = m.expiration;
      m.updated = sim.clock;
      for (const p of Object.values(sim.table("positions")).filter((x) => x.ticker === m.ticker && x.position !== 0)) {
        const payout = (m.outcome === "yes" ? Math.max(0, p.position) : Math.max(0, -p.position)) * UNIT;
        account(sim, p.user).cash += payout;
        if (p.user !== HOUSE) sim.put("settlements", { id: `${p.user}:${m.ticker}`, user: p.user, ticker: m.ticker, event: m.event, result: m.outcome, yes: Math.max(0, p.position), no: Math.max(0, -p.position), yes_cost: p.position > 0 ? p.cost : 0, no_cost: p.position < 0 ? p.cost : 0, revenue: payout, fees: 0, settled: m.settled });
        Object.assign(p, { realized: p.realized + payout - p.cost, cost: 0, position: 0, updated: sim.clock });
      }
      m.open_interest = 0;
      sim.emit("market.settled", { ticker: m.ticker, result: m.outcome }, []);
    }
  }
}

// ---------- scenarios ----------

function seed(sim: Sim, withMarkets: boolean) {
  sim.put("keys", { id: KALSHI_DEMO_KEY_ID, name: "understudy demo key", public_key: DEMO_PUBLIC_KEY_PEM, user: ME, created: sim.clock });
  sim.put("accounts", { id: ME, cash: 500 * UNIT });
  sim.put("accounts", { id: HOUSE, cash: 1_000_000 * UNIT });
  if (!withMarkets) return;
  const day = 864e5;
  sim.put("events", { id: "KXHIGHNY-26JAN02", series_ticker: "KXHIGHNY", title: "Highest temperature in NYC on Jan 2, 2026?", sub_title: "On Jan 2, 2026", category: "Climate and Weather", mutually_exclusive: true, settlement_sources: [{ name: "National Weather Service", url: "https://www.weather.gov/" }] });
  sim.put("events", { id: "KXFEDDECISION-26JAN", series_ticker: "KXFEDDECISION", title: "Fed decision in January 2026?", sub_title: "Jan 28, 2026 meeting", category: "Economics", mutually_exclusive: true, settlement_sources: [{ name: "Federal Reserve", url: "https://www.federalreserve.gov/" }] });
  const market = (ticker: string, event: string, series: string, title: string, yes: string, no: string, closeIn: number, outcome: "yes" | "no", bids: [number, number][], asks: [number, number][]) => {
    sim.put("markets", { id: ticker, ticker, event, series, title, yes_sub_title: yes, no_sub_title: no, rules: `If ${yes} happens, the market resolves to Yes.`, created: sim.clock - day, open: sim.clock - day, close: sim.clock + closeIn, expiration: sim.clock + closeIn + 3_600_000, status: "active", outcome, strike_type: ticker.includes("-T") ? "greater" : "structured", ...(ticker.includes("-T") ? { floor_strike: Number(ticker.split("-T").pop()) } : {}), volume: 1200, volume_24h: 300, open_interest: 800, last: bids[0][0], prev_last: bids[0][0] });
    for (const [price, n] of bids) sim.put("orders", newOrder(sim, HOUSE, ticker, {}, "bid", price, n, "good_till_canceled", "resting"));
    for (const [price, n] of asks) sim.put("orders", newOrder(sim, HOUSE, ticker, {}, "ask", price, n, "good_till_canceled", "resting"));
  };
  // Settles Yes. Book: YES bids 0.40 x 50 and 0.38 x 100; YES asks 0.43 x 20 and 0.45 x 80.
  market("KXHIGHNY-26JAN02-T45", "KXHIGHNY-26JAN02", "KXHIGHNY", "Will the high in NYC be 45F or above on Jan 2, 2026?", "45F or above", "Below 45F", day, "yes", [[4000, 50], [3800, 100]], [[4300, 20], [4500, 80]]);
  // Settles No, and stays open for 27 days.
  market("KXFEDDECISION-26JAN-C25", "KXFEDDECISION-26JAN", "KXFEDDECISION", "Will the Fed cut rates by 25bps in January 2026?", "Cut 25bps", "No 25bps cut", 27 * day, "no", [[1800, 200]], [[2100, 150], [2400, 300]]);
}

export const kalshi: Vendor = {
  name: "kalshi",
  title: "Kalshi",
  defaultPort: 4031,
  connect: (url) => `new MarketApi(new Configuration({ apiKey: KALSHI_DEMO_KEY_ID, privateKeyPem: KALSHI_DEMO_PRIVATE_KEY_PEM, basePath: "${url}${BASE}" }))`,
  parseBody(raw) {
    return raw ? JSON.parse(raw) : {};
  },
  async handle(req, sim) {
    return (await dispatch(routes, req.method, req.path, { req, sim, b: req.body, q: req.query })) ?? fail(404, "not_found", `No API at ${req.method} ${req.path}.`);
  },
  onAdvance,
  pageParam: { name: "limit", default: 100 },
  rateLimit: { requests: 20, perMs: 1000, status: 429, note: "Kalshi's Basic tier: 20 requests a second" },
  rejected(status) {
    if (status === 401) return fail(401, "authentication_error", "The API key has been revoked.");
    if (status === 429) return { ...fail(429, "too_many_requests", "Too many requests. Slow down and retry."), headers: { "retry-after": "1" } };
    return fail(status, "internal_server_error", "Internal server error.");
  },
  scenarios: {
    empty: { description: "An account with $500 and the demo API key, and no markets.", load: (sim) => seed(sim, false) },
    markets: {
      description: "Two binary markets with resting liquidity from a market maker: NYC high of 45F or above on Jan 2 (closes in a day, settles Yes) and a 25bp Fed cut in January (closes in 27 days, settles No). The account has $500 and the demo API key.",
      load: (sim) => seed(sim, true),
    },
  },
};
