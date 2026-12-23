// The example request the dashboard offers for each simulator has to work in its starting scenario.
import { expect, it } from "vitest";
import { hubApi } from "../src/core/control.ts";
import { Sim } from "../src/core/sim.ts";
import { DEMO_SCENARIOS, VENDORS } from "../src/vendors.ts";
import { SAMPLES } from "../web/src/samples.ts";

// Kalshi signs each request and Modal speaks gRPC, so neither fits a plain request box.
const NONE = ["kalshi", "modal"];

it("covers every simulator that takes plain requests", () => {
  expect(Object.keys(SAMPLES).sort()).toEqual(Object.keys(VENDORS).filter((n) => !NONE.includes(n)).sort());
});

for (const [name, { method, path, headers, body }] of Object.entries(SAMPLES)) {
  it(`${name}: ${method} ${path}`, async () => {
    const sim = new Sim(VENDORS[name]);
    await sim.reset(DEMO_SCENARIOS[name]);
    const res = await hubApi(new Map([[name, sim]]), "POST", `/sims/${name}/act`, { method, path, headers, raw: body ?? "" }, new URLSearchParams());
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(res.body?.ok ?? true, JSON.stringify(res.body)).toBe(true);
    expect(res.body?.errors, JSON.stringify(res.body)).toBeUndefined();
    expect(sim.calls).toHaveLength(1);
  });
}
