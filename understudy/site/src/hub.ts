// The hosted dashboard has no server. This starts the simulators in the page and answers the
// dashboard's own /api requests from them, through the same control code the server uses.
import "./node/buffer.ts";
import { hubApi } from "../../src/core/control.ts";
import { Sim, type Vendor } from "../../src/core/sim.ts";
import { DEMO_SCENARIOS, VENDORS } from "../../src/vendors.ts";

export async function start() {
  const sims = new Map<string, Sim>();
  for (const [name, vendor] of Object.entries(VENDORS) as [string, Vendor | undefined][]) {
    if (!vendor) continue;
    const sim = new Sim(vendor);
    sim.port = vendor.defaultPort;
    await sim.reset(DEMO_SCENARIOS[name]);
    sims.set(name, sim);
  }

  const real = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return real(input, init);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const r = await hubApi(sims, init?.method ?? "GET", url.pathname.slice("/api".length), body, url.searchParams);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
  };

  // The dashboard listens to /api/stream for "something changed" and rereads what it shows.
  window.EventSource = class {
    onopen?: () => void;
    onmessage?: () => void;
    private off: (() => void)[];
    constructor() {
      this.off = [...sims.values()].map((s) => s.on(() => this.onmessage?.()));
      setTimeout(() => this.onopen?.());
    }
    close() {
      for (const f of this.off) f();
    }
  } as unknown as typeof EventSource;

  return sims;
}
