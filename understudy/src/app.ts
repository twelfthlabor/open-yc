// Starts the chosen simulators and the hub. Shared by the CLI and the MCP server.
import type { Server } from "node:net";
import { Sim, type Vendor } from "./core/sim.ts";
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
import { startHub, startSim } from "./server.ts";

export const VENDORS: Record<string, Vendor> = { stripe, slack, github, resend, notion, airtable, anthropic, linear, posthog, s3, gmail, drive, jira, clerk, dropbox, paypal, lob, okta, shopify, quickbooks, kalshi, modal, word };
/** The scenario each simulator starts in unless told otherwise. */
export const DEMO_SCENARIOS: Record<string, string> = { stripe: "roastery", slack: "harbor", github: "widgets", resend: "newsletter", notion: "tracker", airtable: "crm", anthropic: "support-agent", linear: "roadmap", posthog: "growth", s3: "assets", gmail: "inbox", drive: "team", jira: "sprint", clerk: "saas", dropbox: "studio", paypal: "shop", lob: "mailroom", okta: "workforce", shopify: "store", quickbooks: "books", kalshi: "markets", modal: "workspace", word: "documents" };

export interface AppOptions {
  only?: string[];
  hubPort?: number;
  /** Port per simulator; 0 picks a free one. Defaults to each vendor's port. */
  ports?: Record<string, number>;
  scenarios?: Record<string, string>;
  forwards?: Record<string, string[]>;
  host?: string;
  dist: string;
  seed?: number;
  hub?: boolean;
}

export async function startApp(o: AppOptions) {
  const names = o.only?.length ? o.only : Object.keys(VENDORS);
  for (const n of names) if (!VENDORS[n]) throw new Error(`unknown simulator "${n}"; choose from ${Object.keys(VENDORS).join(", ")}`);
  const sims = new Map<string, Sim>();
  const servers: Server[] = [];
  const closeAll = () => Promise.all(servers.map((s) => new Promise((ok) => s.close(ok))));
  try {
    for (const n of names) {
      const sim = new Sim(VENDORS[n], o.seed ?? 42);
      sim.forwards = o.forwards?.[n] ?? [];
      await sim.reset(o.scenarios?.[n] ?? DEMO_SCENARIOS[n] ?? "empty");
      sims.set(n, sim);
      servers.push(await startSim(sim, sims, o.ports?.[n] ?? VENDORS[n].defaultPort, { host: o.host }));
    }
    let hubPort = 0;
    if (o.hub !== false) {
      const hub = await startHub(sims, o.hubPort ?? 4010, o.dist, { host: o.host });
      servers.push(hub.server);
      hubPort = hub.port;
    }
    return { sims, hubPort, close: closeAll };
  } catch (e) {
    await closeAll();
    const err = e as NodeJS.ErrnoException & { port?: number };
    if (err.code === "EADDRINUSE") throw new Error(`port ${err.port ?? ""} is in use; pass --port-base, or stop the other process`);
    throw e;
  }
}
