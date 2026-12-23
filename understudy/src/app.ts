// Starts the chosen simulators and the hub. Shared by the CLI and the MCP server.
import type { Server } from "node:net";
import { Sim } from "./core/sim.ts";
import { startHub, startSim } from "./server.ts";
import { DEMO_SCENARIOS, VENDORS } from "./vendors.ts";

export { DEMO_SCENARIOS, VENDORS };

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
