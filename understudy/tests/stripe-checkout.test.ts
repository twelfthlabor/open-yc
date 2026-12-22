// Checkout Sessions: created with the official SDK, paid on the page the session's url points at.
import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { stripe as vendor } from "../src/sims/stripe.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let s: Stripe;
const sim = () => env.sim("stripe");
beforeAll(async () => {
  env = await boot([vendor]);
  s = new Stripe("sk_test_understudy", { host: "127.0.0.1", port: sim().port, protocol: "http", maxNetworkRetries: 0 });
});
afterAll(() => env.close());
beforeEach(() => sim().reset("empty"));

const events = async () => ((await ctl(sim(), "GET", "/events")).body as { type: string }[]).map((e) => e.type);
const mug = { price_data: { currency: "usd", unit_amount: 1099, product_data: { name: "Mug <large>" } }, quantity: 2 };
const start = (over: Partial<Stripe.Checkout.SessionCreateParams> = {}) =>
  s.checkout.sessions.create({ mode: "payment", success_url: "https://shop.example/thanks?session_id={CHECKOUT_SESSION_ID}", cancel_url: "https://shop.example/cart", line_items: [mug], client_reference_id: "cart_7", metadata: { cart: "7" }, ...over });
const pay = (url: string, card = "pm_card_visa", email = "ada@example.com") => fetch(url, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ card, email, name: "Ada Park" }) });

describe("Checkout Sessions", () => {
  it("opens with the line items priced and nothing paid", async () => {
    const cs = await start();
    expect(cs).toMatchObject({ object: "checkout.session", status: "open", payment_status: "unpaid", amount_total: 2198, currency: "usd", payment_intent: null, customer: null, client_reference_id: "cart_7", ui_mode: "hosted_page" });
    expect(cs.expires_at - cs.created).toBe(86400);
    const items = await s.checkout.sessions.listLineItems(cs.id);
    expect(items.data[0]).toMatchObject({ object: "item", description: "Mug <large>", quantity: 2, amount_total: 2198 });
    const page = await (await fetch(cs.url!)).text();
    expect(page).toContain("$21.98");
    expect(page).toContain("Mug &lt;large&gt;"); // names come from the caller, so they are escaped
  });

  it("is paid on its page, which then returns to success_url", async () => {
    const cs = await start();
    const res = await pay(cs.url!);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`https://shop.example/thanks?session_id=${cs.id}`);
    const done = await s.checkout.sessions.retrieve(cs.id, { expand: ["payment_intent", "line_items"] });
    expect(done).toMatchObject({ status: "complete", payment_status: "paid", url: null, customer: null, customer_details: { email: "ada@example.com", name: "Ada Park" } });
    expect(done.payment_intent).toMatchObject({ status: "succeeded", amount: 2198 });
    expect(done.line_items!.data).toHaveLength(1);
    expect((await events()).slice(-2)).toEqual(["payment_intent.succeeded", "checkout.session.completed"]);
    expect((await s.checkout.sessions.list({ payment_intent: (done.payment_intent as Stripe.PaymentIntent).id })).data.map((x) => x.id)).toEqual([cs.id]);
    expect((await pay(cs.url!)).status).toBe(410); // a second submit does not charge again
    expect((await s.paymentIntents.list()).data).toHaveLength(1);
  });

  it("stays open after a decline, so another card can be tried", async () => {
    const cs = await start({ customer_creation: "always" });
    const bad = await pay(cs.url!, "pm_card_chargeDeclinedInsufficientFunds");
    expect(bad.status).toBe(402);
    expect(await bad.text()).toContain("Your card has insufficient funds.");
    expect((await s.checkout.sessions.retrieve(cs.id)).status).toBe("open");
    expect((await pay(cs.url!)).status).toBe(303);
    const done = await s.checkout.sessions.retrieve(cs.id, { expand: ["customer"] });
    expect(done.customer).toMatchObject({ email: "ada@example.com" });
    expect((await s.paymentIntents.list()).data).toHaveLength(1);
  });

  it("starts a subscription, with a trial when asked", async () => {
    const product = await s.products.create({ name: "Beans" });
    const price = await s.prices.create({ product: product.id, currency: "usd", unit_amount: 1800, recurring: { interval: "month" } });
    const sub = async (over = {}) => {
      const cs = await start({ mode: "subscription", line_items: [{ price: price.id, quantity: 1 }], ...over });
      expect((await pay(cs.url!)).status).toBe(303);
      return s.checkout.sessions.retrieve(cs.id, { expand: ["subscription"] });
    };
    const now = await sub();
    expect(now).toMatchObject({ payment_status: "paid", payment_intent: null, customer: expect.stringMatching(/^cus_/), subscription: { status: "active" } });
    const trial = await sub({ subscription_data: { trial_period_days: 7, metadata: { plan: "beans" } } });
    expect(trial).toMatchObject({ payment_status: "paid", subscription: { status: "trialing", metadata: { plan: "beans" } } });
    // Declined on the page: no half-made subscription is left behind.
    const cs = await start({ mode: "subscription", line_items: [{ price: price.id, quantity: 1 }] });
    expect((await pay(cs.url!, "pm_card_visa_chargeDeclined")).status).toBe(402);
    expect((await s.subscriptions.list({ status: "all" })).data).toHaveLength(2);
  });

  it("expires by hand and by the clock", async () => {
    const a = await start();
    expect(await s.checkout.sessions.expire(a.id)).toMatchObject({ status: "expired", url: null });
    await expect(s.checkout.sessions.expire(a.id)).rejects.toThrow(/can be expired/);
    const b = await start();
    await ctl(sim(), "POST", "/clock", { advance: "25h" });
    expect((await s.checkout.sessions.retrieve(b.id)).status).toBe("expired");
    expect((await pay(b.url!)).status).toBe(410);
    expect((await events()).filter((e) => e === "checkout.session.expired")).toHaveLength(2);
    expect((await s.checkout.sessions.list({ status: "expired" })).data).toHaveLength(2);
  });

  it("refuses what Stripe refuses, and says what it doesn't simulate", async () => {
    await expect(start({ line_items: undefined })).rejects.toThrow("Missing required param: line_items.");
    await expect(start({ mode: undefined as never })).rejects.toThrow("Missing required param: mode.");
    await expect(start({ mode: "subscription" })).rejects.toThrow(/recurring price/);
    await expect(start({ expires_at: 1 })).rejects.toThrow(/30 minutes/);
    await expect(start({ customer: "cus_nope" })).rejects.toThrow("No such customer");
    await expect(start({ mode: "setup" })).rejects.toThrow(/understudy doesn't simulate/);
    await expect(start({ wat: 1 } as never)).rejects.toThrow("Received unknown parameter: wat");
  });
});
