import type { Server } from "node:net";
import { Sim, type Vendor } from "../src/core/sim.ts";
import { startSim } from "../src/server.ts";

/** Start simulators on free ports; returns them by name and a close function. */
export async function boot(vendors: Vendor[], scenario?: Record<string, string>) {
  const sims = new Map<string, Sim>();
  const servers: Server[] = [];
  for (const v of vendors) {
    const sim = new Sim(v);
    sims.set(v.name, sim);
    await sim.reset(scenario?.[v.name] ?? "empty");
    servers.push(await startSim(sim, sims, 0));
  }
  return {
    sims,
    sim: (name: string) => sims.get(name)!,
    close: () => Promise.all(servers.map((s) => new Promise((ok) => s.close(ok)))),
  };
}

export async function ctl(sim: Sim, method: string, path: string, body?: unknown) {
  const r = await fetch(`${sim.baseUrl}/_understudy${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
