import { expect, it } from "vitest";
import { accept, addJob, assign, decline, editJob, editTech, ownerOf, readDay, setStatus } from "../src/core/day.ts";
import { schedule, suggest } from "../src/core/plan.ts";
import { makeShop } from "../src/core/sample.ts";
import { randomFrom } from "../src/core/solve.ts";
import type { Day, Status } from "../src/core/types.ts";

/** Random edits to random days. Whatever a dispatcher does, the board has to keep its own rules. */
it("keeps its rules through random days", () => {
  for (let seed = 1; seed <= 40; seed++) {
    const random = randomFrom(seed * 77);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
    let day: Day = makeShop(seed, { techs: 1 + Math.floor(random() * 8), jobs: 1 + Math.floor(random() * 26), past: Math.floor(random() * 300) }).day;
    for (let step = 0; step < 14; step++) {
      const what = random();
      const now = day.now as number;
      const job = pick(day.jobs);
      const tech = pick(day.techs);
      if (what < 0.35) {
        const before = day;
        const taken = suggest(day, now, 200).filter(() => random() < 0.8);
        day = taken.reduce(accept, day);
        for (const { gain, moves } of taken) {
          expect(gain).toBeGreaterThanOrEqual(20);
          for (const m of moves) {
            expect(m.why).not.toMatch(/NaN|undefined|Infinity/);
            const j = day.jobs.find((x) => x.id === m.job)!;
            if (m.to) expect(day.techs.find((t) => t.id === m.to)).toMatchObject({ skills: expect.arrayContaining([j.skill]) });
            const last = before.techs.find((t) => t.id === m.from);
            expect(j.status === "open" && (!j.pinned || !last || last.out)).toBe(true);
          }
        }
      } else if (what < 0.45) day = editTech(day, tech.id, { out: !tech.out });
      else if (what < 0.55 && job.status === "open") day = editJob(day, job.id, { minutes: 5 + Math.floor(random() * 300) });
      else if (what < 0.7 && ownerOf(day, job.id)) day = setStatus(day, job.id, pick<Status>(["open", "working", "done", "canceled"]), now);
      else if (what < 0.8 && job.status === "open") day = assign(day, job.id, random() < 0.2 ? null : tech.id, now);
      else if (what < 0.88) day = { ...day, now: Math.min(1400, now + Math.floor(random() * 120)) };
      else if (what < 0.93) day = addJob(day, { ...job, id: `n${step}`, status: "open", pinned: false, place: random() < 0.3 ? undefined : job.place });
      else { const [s] = suggest(day, now, 200); if (s) day = decline(day, s); }

      const ids = Object.values(day.routes).flat();
      expect(new Set(ids).size).toBe(ids.length);
      const { stops, totals } = schedule(day);
      expect(Object.values(totals).every((n) => Number.isFinite(n) && n >= 0)).toBe(true);
      for (const list of Object.values(stops)) {
        list.forEach((s, i) => { if (i && day.jobs.find((j) => j.id === s.job)!.status === "open") expect(s.start).toBeGreaterThanOrEqual(list[i - 1].end - 1e-6); });
      }
      expect(readDay(JSON.stringify(day))).not.toBeNull();
    }
  }
}, 60_000);
