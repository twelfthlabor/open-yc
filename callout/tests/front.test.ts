import { describe, expect, it } from "vitest";
import { accept } from "../src/core/day.ts";
import { schedule, suggest } from "../src/core/plan.ts";
import { sampleDay, TOWN } from "../src/core/sample.ts";
import { along, way } from "../web/src/front/roads.ts";
import { catchUp, stopsOf, where, type Run } from "../web/src/front/run.ts";

const replan = (run: Run): Run => ({ ...run, day: suggest(run.day, run.since).reduce(accept, run.day) });
const morning = replan({ day: sampleDay(), since: 450, drives: {} });
const place = (lat: number, lng: number) => ({ lat, lng });

describe("the day on the front page", () => {
  it("has every technician and job on the map, with a road between any two places", () => {
    for (const [, lat, lng] of TOWN) {
      const path = way(place(TOWN[0][1], TOWN[0][2]), place(lat, lng));
      expect(path.length).toBeGreaterThan(lat === TOWN[0][1] && lng === TOWN[0][2] ? 0 : 1);
      expect(along(path, 1).map(Math.round)).toEqual(path.at(-1)!.map(Math.round));
    }
  });

  it("doesn't move a van that is still working when someone goes home", () => {
    for (const { id } of morning.day.techs) for (const t of [500, 583, 640, 777, 901]) {
      const before = stopsOf(morning);
      const next = replan(catchUp(morning, t, id));
      const after = stopsOf(next);
      for (const tech of morning.day.techs) {
        const now = where(next.day, after, tech.id, t);
        if (tech.id === id) { expect(now.doing).toBe("off"); continue; }
        const was = where(morning.day, before, tech.id, t);
        const spot = (w: typeof now) => along(way(w.from, w.to), w.along).map((n) => Math.round(n));
        expect(spot(now), `${tech.name} when ${id} leaves at ${t}`).toEqual(spot(was));
      }
    }
  });

  it("keeps finished work finished, and covers what Carla leaves behind", () => {
    const next = replan(catchUp(morning, 583, "t3"));
    const done = next.day.jobs.filter((j) => j.status === "done").map((j) => j.id);
    const ended = Object.values(stopsOf(morning)).flat().filter((s) => s.end <= 583).map((s) => s.job);
    expect(done.sort()).toEqual(ended.sort());
    expect(next.day.routes.t3.filter((id) => !done.includes(id))).toEqual([]);
    expect(schedule(next.day, 583).totals.placed).toBe(24);
  });

  it("can lose a second person", () => {
    const twice = replan(catchUp(replan(catchUp(morning, 583, "t3")), 700, "t1"));
    expect(where(twice.day, stopsOf(twice), "t3", 700).doing).toBe("off");
    expect(twice.day.techs.filter((t) => t.out)).toHaveLength(2);
  });
});
