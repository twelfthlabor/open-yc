// The PayPal simulator, driven only through @paypal/paypal-server-sdk.
import { ApiError, CheckoutPaymentIntent, Client, Environment, OrdersController, PaymentsController } from "@paypal/paypal-server-sdk";
import axios from "axios";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { paypal as vendor } from "../src/sims/paypal.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let orders: OrdersController;
let payments: PaymentsController;
const sim = () => env.sim("paypal");

beforeAll(async () => {
  env = await boot([vendor], { paypal: "shop" });
  const base = sim().baseUrl;
  const http = axios.getAdapter("http");
  // The SDK has no base-URL option; this sends its sandbox requests to the simulator.
  const client = new Client({
    clientCredentialsAuthCredentials: { oAuthClientId: "harbor-client", oAuthClientSecret: "harbor-secret" },
    environment: Environment.Sandbox,
    unstable_httpClientOptions: { adapter: (cfg: { url?: string }) => http({ ...cfg, url: cfg.url!.replace("https://api-m.sandbox.paypal.com", base) } as never) },
  } as never);
  orders = new OrdersController(client);
  payments = new PaymentsController(client);
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("shop");
});

async function issue(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as ApiError & { result?: { details?: { issue: string }[] } };
  expect(e).toBeInstanceOf(ApiError);
  return `${e.statusCode} ${(e.result as { details?: { issue: string }[] })?.details?.[0]?.issue ?? JSON.parse(String(e.body)).details?.[0]?.issue}`;
}

const unit = (value: string) => ({ amount: { currencyCode: "USD", value } });

describe("orders", () => {
  it("creates, refuses capture before approval, approves via the link, captures with fees", async () => {
    const made = (await orders.createOrder({ body: { intent: CheckoutPaymentIntent.Capture, purchaseUnits: [unit("25.00")] } })).result;
    expect(made.status).toBe("CREATED");
    expect(await issue(orders.captureOrder({ id: made.id! }))).toBe("422 ORDER_NOT_APPROVED");
    const approveLink = made.links!.find((l) => l.rel === "approve")!.href;
    expect((await fetch(approveLink)).status).toBe(200);
    const done = (await orders.captureOrder({ id: made.id! })).result;
    expect(done.status).toBe("COMPLETED");
    const cap = done.purchaseUnits![0].payments!.captures![0];
    // 3.49% of $25.00 is $0.87, plus $0.49.
    expect(cap.sellerReceivableBreakdown?.paypalFee?.value).toBe("1.36");
    expect(cap.sellerReceivableBreakdown?.netAmount?.value).toBe("23.64");
    expect(await issue(orders.captureOrder({ id: made.id! }))).toBe("422 ORDER_ALREADY_CAPTURED");
    expect((await ctl(sim(), "GET", "/events")).body.map((e: { type: string }) => e.type)).toEqual(["CHECKOUT.ORDER.CREATED", "CHECKOUT.ORDER.APPROVED", "PAYMENT.CAPTURE.COMPLETED"]);
  });

  it("validates amounts and breakdowns, and is idempotent on PayPal-Request-Id", async () => {
    expect(await issue(orders.createOrder({ body: { intent: CheckoutPaymentIntent.Capture, purchaseUnits: [unit("12.345")] } }))).toBe("400 INVALID_PARAMETER_SYNTAX");
    expect(await issue(orders.createOrder({ body: { intent: CheckoutPaymentIntent.Capture, purchaseUnits: [{ amount: { currencyCode: "USD", value: "20.00", breakdown: { itemTotal: { currencyCode: "USD", value: "18.00" } } } }] } }))).toBe("422 AMOUNT_MISMATCH");
    expect(await issue(orders.createOrder({ body: { intent: CheckoutPaymentIntent.Capture, purchaseUnits: [{ amount: { currencyCode: "USD", value: "20.00", breakdown: { itemTotal: { currencyCode: "USD", value: "20.00" } } }, items: [{ name: "Mug", quantity: "3", unitAmount: { currencyCode: "USD", value: "9.00" } }] }] } }))).toBe("422 ITEM_TOTAL_MISMATCH");
    const a = (await orders.createOrder({ body: { intent: CheckoutPaymentIntent.Capture, purchaseUnits: [unit("5.00")] }, paypalRequestId: "req-1" })).result;
    const b = (await orders.createOrder({ body: { intent: CheckoutPaymentIntent.Capture, purchaseUnits: [unit("5.00")] }, paypalRequestId: "req-1" })).result;
    expect(b.id).toBe(a.id);
    await orders.patchOrder({ id: a.id!, body: [{ op: "replace" as never, path: "/purchase_units/@reference_id=='default'/amount", value: { currency_code: "USD", value: "7.00" } }] });
    expect((await orders.getOrder({ id: a.id! })).result.purchaseUnits![0].amount!.value).toBe("7.00");
  });
});

describe("refunds", () => {
  it("refunds partially then fully, and refuses over-refunds", async () => {
    const seeded = (await ctl(sim(), "GET", "/state")).body.captures;
    const capId = Object.keys(seeded)[0];
    const part = (await payments.refundCapturedPayment({ captureId: capId, body: { amount: { currencyCode: "USD", value: "9.00" } } })).result;
    expect(part.sellerPayableBreakdown?.totalRefundedAmount?.value).toBe("9.00");
    expect((await payments.getCapturedPayment({ captureId: capId })).result.status).toBe("PARTIALLY_REFUNDED");
    expect(await issue(payments.refundCapturedPayment({ captureId: capId, body: { amount: { currencyCode: "USD", value: "30.00" } } }))).toBe("422 REFUND_AMOUNT_EXCEEDED");
    const rest = (await payments.refundCapturedPayment({ captureId: capId, body: {} })).result;
    expect(rest.amount?.value).toBe("27.00");
    expect((await payments.getCapturedPayment({ captureId: capId })).result.status).toBe("REFUNDED");
    expect(await issue(payments.refundCapturedPayment({ captureId: capId, body: {} }))).toBe("422 CAPTURE_FULLY_REFUNDED");
  });

  it("rejects calls without a token it issued", async () => {
    const r = await fetch(`${sim().baseUrl}/v2/checkout/orders/X`, { headers: { authorization: "Bearer made-up" } });
    expect(r.status).toBe(401);
  });
});
