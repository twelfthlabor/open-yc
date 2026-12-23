// Every simulator, and the scenario each one starts in.
import type { Vendor } from "./core/sim.ts";
import { airtable } from "./sims/airtable.ts";
import { anthropic } from "./sims/anthropic.ts";
import { drive } from "./sims/drive.ts";
import { github } from "./sims/github.ts";
import { gmail } from "./sims/gmail.ts";
import { jira } from "./sims/jira.ts";
import { clerk } from "./sims/clerk.ts";
import { dropbox } from "./sims/dropbox.ts";
import { paypal } from "./sims/paypal.ts";
import { lob } from "./sims/lob.ts";
import { okta } from "./sims/okta.ts";
import { shopify } from "./sims/shopify.ts";
import { quickbooks } from "./sims/quickbooks.ts";
import { kalshi } from "./sims/kalshi.ts";
import { modal } from "./sims/modal.ts";
import { word } from "./sims/word.ts";
import { linear } from "./sims/linear.ts";
import { notion } from "./sims/notion.ts";
import { posthog } from "./sims/posthog.ts";
import { resend } from "./sims/resend.ts";
import { s3 } from "./sims/s3.ts";
import { slack } from "./sims/slack.ts";
import { stripe } from "./sims/stripe.ts";

export const VENDORS: Record<string, Vendor> = { stripe, slack, github, resend, notion, airtable, anthropic, linear, posthog, s3, gmail, drive, jira, clerk, dropbox, paypal, lob, okta, shopify, quickbooks, kalshi, modal, word };
/** The scenario each simulator starts in unless told otherwise. */
export const DEMO_SCENARIOS: Record<string, string> = { stripe: "roastery", slack: "harbor", github: "widgets", resend: "newsletter", notion: "tracker", airtable: "crm", anthropic: "support-agent", linear: "roadmap", posthog: "growth", s3: "assets", gmail: "inbox", drive: "team", jira: "sprint", clerk: "saas", dropbox: "studio", paypal: "shop", lob: "mailroom", okta: "workforce", shopify: "store", quickbooks: "books", kalshi: "markets", modal: "workspace", word: "documents" };
