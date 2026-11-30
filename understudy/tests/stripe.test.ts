// The Stripe simulator, driven only through the official `stripe` Node SDK.
import { createServer } from "node:http";
import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { stripe as vendor, FORWARD_SECRET } from "../src/sims/stripe.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let s: Stripe;
const sim = () => env.sim("stripe");
const client = (opts: Record<string, unknown> = {}) => new Stripe("sk_test_understudy", { host: "127.0.0.1", port: sim().port, protocol: "http", maxNetworkRetries: 0, ...opts });

beforeAll(async () => {
  env = await boot([vendor]);
  s = client();
});
afterAll(() => env.close());
beforeEach(async () => {
  sim().forwards = [];
  sim().setNetwork({});
  await sim().reset("empty");
});

async function card(customer: string, token = "pm_card_visa") {
  const pm = await s.paymentMethods.attach(token, { customer });
  await s.customers.update(customer, { invoice_settings: { default_payment_method: pm.id } });
  return pm;
}

describe("customers", () => {
  it("creates, reads, updates, lists, searches and deletes", async () => {
    const a = await s.customers.create({ email: "a@example.com", name: "A", metadata: { tier: "gold" } });
    expect(a.id).toMatch(/^cus_\w{14}$/);
    expect(a.object).toBe("customer");
    expect(a.metadata).toEqual({ tier: "gold" });
    await s.customers.create({ email: "b@example.com" });
    const upd = await s.customers.update(a.id, { name: "Ada", metadata: { tier: "", region: "eu" } });
    expect(upd.name).toBe("Ada");
    expect(upd.metadata).toEqual({ region: "eu" });
    const page = await s.customers.list({ limit: 1 });
    expect(page.data).toHaveLength(1);
    expect(page.has_more).toBe(true);
    expect(page.data[0].email).toBe("b@example.com"); // newest first
    const all: string[] = [];
    for await (const c of s.customers.list({ limit: 1 })) all.push(c.email!);
    expect(all).toEqual(["b@example.com", "a@example.com"]);
    expect((await s.customers.list({ email: "a@example.com" })).data.map((c) => c.id)).toEqual([a.id]);
    expect((await s.customers.search({ query: "email:'a@example.com'" })).data[0].id).toBe(a.id);
    expect((await s.customers.search({ query: "metadata['region']:'eu'" })).data).toHaveLength(1);
    const del = await s.customers.del(a.id);
    expect(del.deleted).toBe(true);
    expect(((await s.customers.retrieve(a.id)) as Stripe.DeletedCustomer).deleted).toBe(true);
  });

  it("returns Stripe's errors for missing objects and unknown parameters", async () => {
    await expect(s.customers.retrieve("cus_nope")).rejects.toMatchObject({ type: "StripeInvalidRequestError", code: "resource_missing", statusCode: 404, message: expect.stringContaining("No such customer: 'cus_nope'") });
    await expect(s.customers.create({ emial: "typo@example.com" } as never)).rejects.toMatchObject({ type: "StripeInvalidRequestError", message: expect.stringContaining("Received unknown parameter: emial"), param: "emial" });
  });

  it("refuses live keys and missing keys", async () => {
    const live = new Stripe("sk_live_abc123456789", { host: "127.0.0.1", port: sim().port, protocol: "http", maxNetworkRetries: 0 });
    await expect(live.customers.list()).rejects.toMatchObject({ type: "StripeAuthenticationError", statusCode: 401 });
    const r = await fetch(`${sim().baseUrl}/v1/customers`);
    expect(r.status).toBe(401);
  });
});

describe("payments", () => {
  it("confirms a PaymentIntent and creates the charge", async () => {
    const cus = await s.customers.create({ email: "p@example.com" });
    const pi = await s.paymentIntents.create({ amount: 2500, currency: "usd", customer: cus.id, payment_method: "pm_card_visa", confirm: true, expand: ["latest_charge"] });
    expect(pi.status).toBe("succeeded");
    expect(pi.amount_received).toBe(2500);
    const ch = pi.latest_charge as Stripe.Charge;
    expect(ch.object).toBe("charge");
    expect(ch.paid).toBe(true);
    expect(ch.payment_method_details?.card?.last4).toBe("4242");
    expect((await s.charges.list({ payment_intent: pi.id })).data).toHaveLength(1);
  });

  it("declines with a card error and leaves the intent retryable", async () => {
    const pi = await s.paymentIntents.create({ amount: 900, currency: "usd" });
    expect(pi.status).toBe("requires_payment_method");
    const err = await s.paymentIntents.confirm(pi.id, { payment_method: "pm_card_chargeDeclinedInsufficientFunds" }).catch((e) => e);
    expect(err).toBeInstanceOf(Stripe.errors.StripeCardError);
    expect(err.code).toBe("card_declined");
    expect(err.decline_code).toBe("insufficient_funds");
    expect(err.statusCode).toBe(402);
    const after = await s.paymentIntents.retrieve(pi.id);
    expect(after.status).toBe("requires_payment_method");
    expect(after.last_payment_error?.decline_code).toBe("insufficient_funds");
    const retried = await s.paymentIntents.confirm(pi.id, { payment_method: "pm_card_visa" });
    expect(retried.status).toBe("succeeded");
    expect((await s.charges.list({ payment_intent: pi.id })).data.map((c) => c.status)).toEqual(["succeeded", "failed"]);
  });

  it("enforces minimum amounts and state rules", async () => {
    await expect(s.paymentIntents.create({ amount: 10, currency: "usd" })).rejects.toMatchObject({ code: "amount_too_small" });
    await expect(s.paymentIntents.create({ currency: "usd" } as never)).rejects.toMatchObject({ code: "parameter_missing", param: "amount" });
    const pi = await s.paymentIntents.create({ amount: 1000, currency: "usd", payment_method: "pm_card_visa", confirm: true });
    await expect(s.paymentIntents.cancel(pi.id)).rejects.toMatchObject({ code: "payment_intent_unexpected_state" });
    await expect(s.paymentIntents.capture(pi.id)).rejects.toMatchObject({ code: "payment_intent_unexpected_state" });
  });

  it("captures part of a manual authorization, then refunds", async () => {
    const pi = await s.paymentIntents.create({ amount: 5000, currency: "usd", payment_method: "pm_card_visa", confirm: true, capture_method: "manual" });
    expect(pi.status).toBe("requires_capture");
    expect(pi.amount_capturable).toBe(5000);
    const cap = await s.paymentIntents.capture(pi.id, { amount_to_capture: 4000 });
    expect(cap.status).toBe("succeeded");
    expect(cap.amount_received).toBe(4000);
    const r1 = await s.refunds.create({ payment_intent: pi.id, amount: 1500 });
    expect(r1.status).toBe("succeeded");
    await expect(s.refunds.create({ payment_intent: pi.id, amount: 3000 })).rejects.toMatchObject({ code: "amount_too_large", message: expect.stringContaining("Refund amount ($30.00) is greater than unrefunded amount on charge ($25.00)") });
    const r2 = await s.refunds.create({ payment_intent: pi.id });
    expect(r2.amount).toBe(2500);
    const ch = await s.charges.retrieve(cap.latest_charge as string);
    expect(ch.refunded).toBe(true);
    expect(ch.amount_refunded).toBe(4000);
    await expect(s.refunds.create({ charge: ch.id })).rejects.toMatchObject({ code: "charge_already_refunded" });
    expect((await s.refunds.list({ charge: ch.id })).data).toHaveLength(2);
  });

  it("replays idempotent requests and rejects a reused key with new parameters", async () => {
    const a = await s.customers.create({ email: "i@example.com" }, { idempotencyKey: "key-1" });
    const b = await s.customers.create({ email: "i@example.com" }, { idempotencyKey: "key-1" });
    expect(b.id).toBe(a.id);
    expect((await s.customers.list()).data).toHaveLength(1);
    await expect(s.customers.create({ email: "other@example.com" }, { idempotencyKey: "key-1" })).rejects.toBeInstanceOf(Stripe.errors.StripeIdempotencyError);
  });
});

describe("billing", () => {
  it("renews subscriptions when the clock moves and ends them at period end when asked", async () => {
    const cus = await s.customers.create({ email: "sub@example.com" });
    await card(cus.id);
    const price = await s.prices.create({ currency: "usd", unit_amount: 1200, recurring: { interval: "month" }, product_data: { name: "Plan" } });
    const sub = await s.subscriptions.create({ customer: cus.id, items: [{ price: price.id }], expand: ["latest_invoice"] });
    expect(sub.status).toBe("active");
    expect((sub.latest_invoice as Stripe.Invoice).status).toBe("paid");
    expect(sub.items.data[0].current_period_end - sub.items.data[0].current_period_start).toBe(31 * 86400);
    await ctl(sim(), "POST", "/clock", { advance: "62d" });
    const invoices = await s.invoices.list({ subscription: sub.id });
    expect(invoices.data.map((i) => i.billing_reason)).toEqual(["subscription_cycle", "subscription_cycle", "subscription_create"]);
    expect(invoices.data.every((i) => i.status === "paid")).toBe(true);
    await s.subscriptions.update(sub.id, { cancel_at_period_end: true });
    await ctl(sim(), "POST", "/clock", { advance: "31d" });
    const ended = await s.subscriptions.retrieve(sub.id);
    expect(ended.status).toBe("canceled");
    expect((await s.subscriptions.list({ customer: cus.id })).data).toHaveLength(0);
    expect((await s.subscriptions.list({ customer: cus.id, status: "all" })).data).toHaveLength(1);
  });

  it("goes past_due when a renewal is declined, and recovers when the invoice is paid", async () => {
    const cus = await s.customers.create({ email: "late@example.com" });
    await card(cus.id);
    const price = await s.prices.create({ currency: "usd", unit_amount: 700, recurring: { interval: "week" }, product_data: { name: "Weekly" } });
    const sub = await s.subscriptions.create({ customer: cus.id, items: [{ price: price.id }] });
    const bad = await s.paymentMethods.attach("pm_card_visa_chargeDeclined", { customer: cus.id });
    await s.subscriptions.update(sub.id, { default_payment_method: bad.id });
    await ctl(sim(), "POST", "/clock", { advance: "7d" });
    expect((await s.subscriptions.retrieve(sub.id)).status).toBe("past_due");
    const open = (await s.invoices.list({ subscription: sub.id, status: "open" })).data[0];
    const good = await s.paymentMethods.attach("pm_card_visa", { customer: cus.id });
    const paid = await s.invoices.pay(open.id, { payment_method: good.id });
    expect(paid.status).toBe("paid");
    expect((await s.subscriptions.retrieve(sub.id)).status).toBe("active");
  });

  it("starts trials free and charges when the trial ends", async () => {
    const cus = await s.customers.create({ email: "trial@example.com" });
    await card(cus.id);
    const price = await s.prices.create({ currency: "usd", unit_amount: 2000, recurring: { interval: "month" }, product_data: { name: "Pro" } });
    const sub = await s.subscriptions.create({ customer: cus.id, items: [{ price: price.id }], trial_period_days: 14 });
    expect(sub.status).toBe("trialing");
    await ctl(sim(), "POST", "/clock", { advance: "14d" });
    expect((await s.subscriptions.retrieve(sub.id)).status).toBe("active");
    const charges = await s.charges.list({ customer: cus.id });
    expect(charges.data.map((c) => c.amount)).toEqual([2000]);
  });
});

describe("webhooks", () => {
  it("delivers signed events that the SDK verifies", async () => {
    const got: { path: string; sig: string; body: string }[] = [];
    const hook = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        got.push({ path: String(req.url), sig: String(req.headers["stripe-signature"]), body });
        res.end("ok");
      });
    });
    await new Promise<void>((ok) => hook.listen(0, "127.0.0.1", ok));
    const port = (hook.address() as { port: number }).port;
    try {
      const we = await s.webhookEndpoints.create({ url: `http://127.0.0.1:${port}/hook`, enabled_events: ["payment_intent.succeeded", "charge.refunded"] });
      expect(we.secret).toMatch(/^whsec_/);
      sim().forwards = [`http://127.0.0.1:${port}/all`];
      const pi = await s.paymentIntents.create({ amount: 1000, currency: "usd", payment_method: "pm_card_visa", confirm: true });
      await s.refunds.create({ payment_intent: pi.id });
      await ctl(sim(), "POST", "/settle");
      const subscribed = got.filter((g) => g.path === "/hook");
      for (const g of subscribed) s.webhooks.constructEvent(g.body, g.sig, we.secret!);
      expect(subscribed.map((g) => JSON.parse(g.body).type).sort()).toEqual(["charge.refunded", "payment_intent.succeeded"]);
      const forwarded = got.filter((g) => g.path === "/all");
      for (const g of forwarded) s.webhooks.constructEvent(g.body, g.sig, FORWARD_SECRET);
      expect(forwarded.length).toBeGreaterThan(4);
      expect(() => s.webhooks.constructEvent(subscribed[0].body, subscribed[0].sig, "whsec_wrong")).toThrow();
      const events = await s.events.list({ type: "charge.*" });
      expect(events.data.map((e) => e.type)).toEqual(["charge.refunded", "charge.succeeded"]);
      const out = (await ctl(sim(), "GET", "/events")).body;
      expect(out.find((e: { type: string }) => e.type === "charge.refunded").deliveries.map((d: { status: number }) => d.status)).toEqual([200, 200]);
    } finally {
      hook.close();
    }
  });
});

describe("faults and determinism", () => {
  it("rejects exactly the calls the network profile names", async () => {
    await ctl(sim(), "POST", "/network", { profile: { "POST /v1/customers": { reject: { on_calls: [1], status: 429, retry_after: 2 } } } });
    await expect(s.customers.create({ email: "x@example.com" })).rejects.toBeInstanceOf(Stripe.errors.StripeRateLimitError);
    const ok = await s.customers.create({ email: "x@example.com" });
    expect(ok.email).toBe("x@example.com");
    const calls = (await ctl(sim(), "GET", "/calls")).body;
    expect(calls[0].fault).toContain("rejected");
    expect(calls[1].fault).toBeUndefined();
  });

  it("lets the SDK's own retries recover from a transient 503", async () => {
    await ctl(sim(), "POST", "/network", { profile: { "POST /v1/customers": { reject: { on_calls: [1], status: 503 } } } });
    const retrying = client({ maxNetworkRetries: 2 });
    const c = await retrying.customers.create({ email: "r@example.com" });
    expect(c.email).toBe("r@example.com");
    expect((await s.customers.list()).data).toHaveLength(1);
  });

  it("produces the same ids after every reset", async () => {
    const first = (await s.customers.create({ email: "d@example.com" })).id;
    await sim().reset("empty");
    expect((await s.customers.create({ email: "d@example.com" })).id).toBe(first);
  });

  it("loads the roastery scenario", async () => {
    await ctl(sim(), "POST", "/scenario", { name: "roastery" });
    expect((await ctl(sim(), "GET", "/calls")).body).toHaveLength(0);
    expect((await s.customers.list()).data).toHaveLength(3);
    expect((await s.subscriptions.list()).data.map((x) => x.status)).toEqual(["active", "active"]);
    expect((await s.charges.list()).data.filter((c) => c.status === "failed")).toHaveLength(1);
    expect((await s.balance.retrieve()).available[0].amount).toBe(1800 * 2 + 6500 - 1500);
  });
});
