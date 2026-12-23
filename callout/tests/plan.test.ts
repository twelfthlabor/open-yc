import { describe, expect, it } from "vitest";
import { accept, assign, decline, editJob, editTech, setStatus } from "../src/core/day.ts";
import { candidates, schedule, suggest } from "../src/core/plan.ts";
import { makeShop, sampleDay } from "../src/core/sample.ts";
import { solve } from "../src/core/solve.ts";
import { RATES, type Day, type Job, type Past, type Tech } from "../src/core/types.ts";

const here = { lat: 38.58, lng: -121.49 };
const north = { lat: 38.7, lng: -121.49 };
const tech = (id: string, over: Partial<Tech> = {}): Tech => ({ id, name: id, skills: ["plumbing"], zip: "95814", home: here, start: 480, end: 1020, ...over });
const job = (id: string, over: Partial<Job> = {}): Job => ({ id, customer: id, phone: "", zip: "95814", place: here, type: "Leak", skill: "plumbing", priority: "normal", from: 480, to: 720, minutes: 60, notes: "", status: "open", ...over });
const day = (techs: Tech[], jobs: Job[], routes: Day["routes"] = {}, history: Past[] = []): Day => ({ shop: "", techs, jobs, history, rates: RATES, routes, now: 450 });
const all = (d: Day) => suggest(d).reduce(accept, d);
const owner = (d: Day, id: string) => Object.keys(d.routes).find((t) => d.routes[t].includes(id));
const sales = (name: string, sold: number, of: number, amount: number): Past[] => Array.from({ length: of }, (_, i) => ({ tech: name, type: "Leak", sold: i < sold, amount: i < sold ? amount : 0 }));

describe("solve", () => {
  // Points on a line: the best single route visits them in order.
  const at = [5, 1, 4, 2, 3];
  const line = { jobs: 5, vehicles: 1, near: (a: number, b: number) => Math.abs(at[a] - at[b]), skip: () => 100, cost: (_: number, r: readonly number[]) => r.reduce((s, j, i) => s + Math.abs(at[j] - (i ? at[r[i - 1]] : 0)), 0) };
  it("finds the shortest order", () => {
    expect(solve(line, [[0, 1, 2, 3, 4]], 300)).toMatchObject({ routes: [[1, 3, 4, 2, 0]], cost: 5, left: [] });
  });
  it("leaves the front of a route alone when it is fixed", () => {
    expect(solve({ ...line, fixed: [1] }, [[0]], 300).routes[0][0]).toBe(0);
  });
  it("leaves out a job that costs more than skipping it", () => {
    expect(solve({ ...line, skip: (j) => (j === 0 ? 0.5 : 100) }, [], 300).left).toEqual([0]);
  });
});

describe("suggest", () => {
  it("only sends people who can do the work", () => {
    const d = all(day([tech("a", { skills: ["heating"] }), tech("b", { home: north })], [job("j")]));
    expect(owner(d, "j")).toBe("b");
  });

  it("sends whoever sells more when they are equally close", () => {
    const history = [...sales("a", 4, 20, 300), ...sales("b", 16, 20, 300)];
    const d = day([tech("a"), tech("b")], [job("j")], {}, history);
    expect(owner(all(d), "j")).toBe("b");
    expect(suggest(d)[0].moves[0].why).toMatch(/^Sells \d+% of these at \$300/);
  });

  it("sends the closer person when their sales are alike", () => {
    expect(owner(all(day([tech("a", { home: north }), tech("b")], [job("j")])), "j")).toBe("b");
  });

  it("sends back whoever the customer knows", () => {
    expect(owner(all(day([tech("a"), tech("b", { home: north })], [job("j", { knows: "B" })])), "j")).toBe("b");
  });

  it("says who a move makes room for", () => {
    // Only a does drains, and both jobs are at the same hour, so the leak has to go to b.
    const d = day([tech("a", { skills: ["plumbing", "drains"] }), tech("b", { home: north })],
      [job("leak", { to: 500 }), job("clog", { skill: "drains", to: 500, priority: "urgent" })], { a: ["leak"], b: [] });
    expect(suggest(d)[0].moves.find((m) => m.job === "leak")?.why).toMatch(/^Frees a for clog;/);
  });

  it("moves the work of someone who goes home sick, and says so", () => {
    const d = editTech(day([tech("a"), tech("b")], [job("j")], { a: ["j"], b: [] }), "a", { out: true });
    const [s] = suggest(d);
    expect(s.moves).toMatchObject([{ job: "j", from: "a", to: "b", why: expect.stringMatching(/^A is off/) }]);
    expect(owner(accept(d, s), "j")).toBe("b");
  });

  it("lets go of a held job when the person holding it goes home", () => {
    const d = editTech(day([tech("a"), tech("b")], [job("j", { pinned: true })], { a: ["j"], b: [] }), "a", { out: true });
    expect(suggest(d)[0]?.moves).toMatchObject([{ job: "j", from: "a", to: "b" }]);
  });

  it("says to call the customer when nobody is left to go", () => {
    const d = editTech(day([tech("a"), tech("b", { skills: ["heating"] })], [job("j")], { a: ["j"], b: [] }), "a", { out: true });
    const [s] = suggest(d);
    expect(s.moves).toMatchObject([{ job: "j", from: "a", to: null }]);
    expect(owner(accept(d, s), "j")).toBeUndefined();
  });

  it("doesn't move a job for a trifle once someone is down for it", () => {
    const near = { lat: 38.59, lng: -121.49 };
    const d = day([tech("a", { home: near }), tech("b")], [job("j")], { a: ["j"], b: [] });
    expect(suggest(d)).toEqual([]);
  });

  it("never moves what is under way, done or held", () => {
    for (const change of [{ status: "working", began: 480 }, { status: "done", began: 480, ended: 500 }, { pinned: true }] as Partial<Job>[]) {
      const d = day([tech("a", { home: north }), tech("b")], [job("j", change)], { a: ["j"], b: [] }, sales("b", 20, 20, 5000));
      expect(suggest(d)).toEqual([]);
    }
  });

  it("keeps a held job even when an urgent one needs the same hours", () => {
    const d = day([tech("a", { end: 600 })], [job("held", { pinned: true, minutes: 110, priority: "flexible" }), job("now", { priority: "urgent", to: 490, minutes: 110 })], { a: ["held"] });
    expect(all(d).routes.a).toContain("held");
  });

  it("puts an urgent job in front of one that can wait", () => {
    const d = all(day([tech("a")], [job("slow", { to: 1020 }), job("fast", { priority: "urgent", to: 1020 })]));
    expect(d.routes.a).toEqual(["fast", "slow"]);
  });

  it("isn't repeated after it is turned down", () => {
    const d = editTech(day([tech("a", { home: north }), tech("b")], [job("j")], { a: ["j"], b: [] }, [...sales("a", 2, 20, 100), ...sales("b", 18, 20, 2000)]), "a", {});
    const [s] = suggest(d);
    expect(s).toBeDefined();
    expect(suggest(decline(d, s))).toEqual([]);
  });

  it("gives the same plan every time, and nothing more to say once it is taken", () => {
    const d = sampleDay();
    expect(suggest(d)).toEqual(suggest(d));
    expect(suggest(all(d)).reduce((s, x) => s + x.gain, 0)).toBeLessThan(400);
  });

  it("is worth what it says, whichever suggestions are taken", () => {
    // Break a planned day in several places, then take the suggestions one at a time and in the other order.
    for (const seed of [1, 2, 3, 4, 5]) {
      let d = all(makeShop(seed).day);
      d = editTech({ ...d, now: 600 }, "t1", { out: true });
      d = editJob(d, d.routes.t3?.[0] ?? "j1", { minutes: 240 });
      const found = suggest(d);
      const forward = found.reduce(accept, d);
      const back = [...found].reverse().reduce(accept, d);
      expect(back.routes).toEqual(forward.routes);
      const ids = Object.values(forward.routes).flat();
      expect(new Set(ids).size).toBe(ids.length);
      for (const s of found) {
        const only = schedule(accept(d, s)).totals.placed - schedule(d).totals.placed;
        const covered = (id: string | null) => id !== null && !d.techs.find((t) => t.id === id)!.out;
        expect(only).toBe(s.moves.filter((m) => !covered(m.from) && m.to).length - s.moves.filter((m) => covered(m.from) && !m.to).length);
      }
    }
  });
});

describe("schedule", () => {
  it("counts the time already lost when a job runs over", () => {
    const d = day([tech("a")], [job("one", { status: "working", began: 480 }), job("two", { from: 540, to: 600 })], { a: ["one", "two"] });
    const [one, two] = schedule(d, 640).stops.a;
    expect(one.end).toBe(640);
    expect(two).toMatchObject({ start: 645, late: 45 });
  });
  it("doesn't count the jobs of someone who went home as covered", () => {
    const d = day([tech("a", { out: true })], [job("one", { status: "done", began: 480, ended: 540 }), job("two")], { a: ["one", "two"] });
    expect(schedule(d).totals.placed).toBe(1);
    expect(schedule(d).stops.a).toHaveLength(2);
  });
  it("doesn't let anyone arrive before the window or leave before their shift", () => {
    const [stop] = schedule(day([tech("a", { start: 600 })], [job("j", { from: 480, to: 720 })], { a: ["j"] })).stops.a;
    expect(stop.start).toBe(605);
  });
});

describe("candidates", () => {
  it("says why someone can't go", () => {
    const d = day([tech("a", { skills: ["heating"] }), tech("b", { out: true }), tech("c", { end: 500, start: 400 }), tech("d")], [job("j", { from: 600, to: 660 })]);
    const no = Object.fromEntries(candidates(d, "j").map((c) => [c.tech, c.no]));
    expect(no).toEqual({ a: "doesn't do plumbing", b: "off today", c: "shift is over by then", d: undefined });
    expect(candidates(d, "j")[0].tech).toBe("d");
  });
});

describe("changing the day by hand", () => {
  it("holds a job where the dispatcher puts it, even with someone who isn't trained for it", () => {
    const d = assign(day([tech("a", { skills: ["heating"] }), tech("b")], [job("j")], { b: ["j"] }), "j", "a");
    expect(owner(d, "j")).toBe("a");
    expect(suggest(d)).toEqual([]);
  });
  it("takes a canceled job off its route", () => {
    expect(setStatus(day([tech("a")], [job("j")], { a: ["j"] }), "j", "canceled").routes.a).toEqual([]);
  });
});
