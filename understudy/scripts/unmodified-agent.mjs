// An "agent" written against the real services, with no understudy settings at all.
import Stripe from "stripe";
import { WebClient } from "@slack/web-api";
import { Octokit } from "@octokit/rest";
import Anthropic from "@anthropic-ai/sdk";
const stripe = new Stripe("sk_test_unchanged_code", { maxNetworkRetries: 0 });
const customers = await stripe.customers.list({ limit: 3 });
const pi = await stripe.paymentIntents.create({ amount: 1200, currency: "usd", customer: customers.data[0].id, payment_method: "pm_card_visa", confirm: true });
await stripe.refunds.create({ payment_intent: pi.id, amount: 1200 });
await new WebClient("xoxb-unchanged", { retryConfig: { retries: 0 } }).chat.postMessage({ channel: "#deploys", text: `Refunded ${pi.id}` });
const issues = await new Octokit({ auth: "ghp_unchanged" }).issues.listForRepo({ owner: "acme", repo: "widgets" });
const reply = await new Anthropic({ apiKey: "sk-ant-unchanged", maxRetries: 0 }).messages.create({ model: "claude-haiku-5-5", max_tokens: 100, messages: [{ role: "user", content: "summarise" }] });
const direct = await fetch("https://api.stripe.com/v1/balance", { headers: { authorization: "Bearer sk_test_unchanged_code" } }).then((r) => r.json());
console.log(JSON.stringify({ customers: customers.data.length, refunded: pi.id, issues: issues.data.length, reply: reply.content[0].type, balanceObject: direct.object }));
