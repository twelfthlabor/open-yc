/** Plans made-up days three ways and scores each by sale odds none of them can see. Usage: node scripts/compare.ts [days] */
import { candidates, schedule, suggest } from "../src/core/plan.ts";
import { makeShop } from "../src/core/sample.ts";
import type { Day } from "../src/core/types.ts";

const NOW = 450;

/** What a careful dispatcher does by hand: urgent first, then by window, each to the closest person who can make it. */
function byHand(day: Day): Day {
  const rank = { urgent: 0, normal: 1, flexible: 2 };
  for (const job of [...day.jobs].sort((a, b) => rank[a.priority] - rank[b.priority] || a.from - b.from)) {
    const free = candidates(day, job.id, NOW).filter((c) => !c.no);
    const best = free.sort((a, b) => a.late - b.late || a.drive - b.drive)[0];
    if (best) day = { ...day, routes: { ...day.routes, [best.tech]: (day.routes[best.tech] ?? []).toSpliced(best.at, 0, job.id) } };
  }
  return day;
}
const planned = (day: Day): Day => ({ ...day, routes: Object.assign({}, ...suggest(day, NOW).map((s) => s.routes)) });

const days = +(process.argv[2] ?? 40);
const ways: Record<string, (day: Day) => Day> = {
  "by hand, closest person": byHand,
  "callout, no sales records": (day) => ({ ...planned({ ...day, history: [] }), history: day.history }),
  callout: planned,
};
const sums = Object.fromEntries(Object.keys(ways).map((w) => [w, { sales: 0, drive: 0, late: 0, lateJobs: 0, overtime: 0, placed: 0 }]));
let wins = 0;
for (let seed = 1; seed <= days; seed++) {
  const { day, truth } = makeShop(seed, { jobs: 30 });
  const real: number[] = [];
  for (const [way, run] of Object.entries(ways)) {
    const { stops, totals } = schedule(run(day), NOW);
    const sum = sums[way];
    let sales = 0;
    for (const tech of day.techs) {
      for (const s of stops[tech.id]) {
        const job = day.jobs.find((j) => j.id === s.job)!;
        const { rate, ticket } = truth(tech.name, job.type, job.age);
        sales += rate * ticket;
        if (s.late > 0) sum.lateJobs++;
      }
    }
    real.push(sales);
    sum.sales += sales;
    sum.drive += totals.drive;
    sum.late += totals.late;
    sum.overtime += totals.overtime;
    sum.placed += totals.placed;
  }
  if (real[2] > real[0]) wins++;
}
console.log(`${days} made-up days of 30 jobs and 8 technicians. Per day:`);
for (const [way, s] of Object.entries(sums)) {
  const per = (n: number, digits = 0) => (n / days).toFixed(digits);
  console.log(`${way.padEnd(26)} sales $${per(s.sales)}  placed ${per(s.placed, 1)}  driving ${per(s.drive / 60, 1)}h  late ${per(s.lateJobs, 1)} jobs, ${per(s.late)} min  overtime ${per(s.overtime)} min`);
}
console.log(`callout outsold dispatching by hand on ${wins} of ${days} days`);
