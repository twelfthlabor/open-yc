// Smoke test for `docker compose up`: drives the containerized simulators from the host with official SDKs.
import Stripe from "stripe";
import { ModalClient } from "modal";
const sims = await (await fetch("http://localhost:4010/api/sims")).json();
const page = await (await fetch("http://localhost:4010/")).text();
const stripe = new Stripe("sk_test_understudy", { host: "localhost", port: 4011, protocol: "http" });
const customers = await stripe.customers.list({ limit: 10 });
process.env.MODAL_SERVER_URL = "http://localhost:4032";
const modal = new ModalClient({ tokenId: "ak-understudy", tokenSecret: "as-understudy", maxRetries: 0 });
const embed = await modal.functions.fromName("harbor-ml", "embed");
const vector = await embed.remote(["refund for order 1042"]);
modal.close();
console.log(JSON.stringify({ simulators: sims.length, dashboardServed: page.includes("<div id=\"root\""), stripeCustomers: customers.data.length, modalVectorLength: vector.length }));
