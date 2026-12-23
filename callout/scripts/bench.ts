/** Scores the planner on Solomon's 56 routing problems. Usage: node scripts/bench.ts <folder with c101.txt ...> [rounds] */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { solve } from "../src/core/solve.ts";

// Best known vehicles and distance, from https://www.sintef.no/projectweb/top/vrptw/100-customers/ (read 2026-12-22).
const BEST = `c101 10 828.94,c102 10 828.94,c103 10 828.06,c104 10 824.78,c105 10 828.94,c106 10 828.94,c107 10 828.94,c108 10 828.94,c109 10 828.94,c201 3 591.56,c202 3 591.56,c203 3 591.17,c204 3 590.60,c205 3 588.88,c206 3 588.49,c207 3 588.29,c208 3 588.32,r101 19 1650.80,r102 17 1486.12,r103 13 1292.68,r104 9 1007.31,r105 14 1377.11,r106 12 1252.03,r107 10 1104.66,r108 9 960.88,r109 11 1194.73,r110 10 1118.84,r111 10 1096.73,r112 9 982.14,r201 4 1252.37,r202 3 1191.70,r203 3 939.50,r204 2 825.52,r205 3 994.43,r206 3 906.14,r207 2 890.61,r208 2 726.82,r209 3 909.16,r210 3 939.37,r211 2 885.71,rc101 14 1696.95,rc102 12 1554.75,rc103 11 1261.67,rc104 10 1135.48,rc105 13 1629.44,rc106 11 1424.73,rc107 11 1230.48,rc108 10 1139.82,rc201 4 1406.94,rc202 3 1365.65,rc203 3 1049.62,rc204 3 798.46,rc205 4 1297.65,rc206 3 1146.32,rc207 3 1061.14,rc208 3 828.14`;
const best = new Map(BEST.split(",").map((line) => { const [name, cars, far] = line.split(" "); return [name, { cars: +cars, far: +far }]; }));

const [folder, rounds = "1500"] = process.argv.slice(2);
if (!folder) throw new Error("Give the folder that holds c101.txt and the rest. They are at https://www.sintef.no/projectweb/top/vrptw/100-customers/");

const sum = { cars: 0, bestCars: 0, far: 0, bestFar: 0, ms: 0, left: 0 };
const files = readdirSync(folder).filter((f) => best.has(f.toLowerCase().replace(".txt", ""))).sort();
for (const file of files) {
  const name = file.toLowerCase().replace(".txt", "");
  const rows = readFileSync(join(folder, file), "utf8").split(/\r?\n/).map((l) => l.trim().split(/\s+/).map(Number));
  const [vehicles, room] = rows.find((r) => r.length === 2 && r.every(Number.isFinite))!;
  // number, x, y, demand, ready, due, service. The first is the depot.
  const at = rows.filter((r) => r.length === 7 && r.every(Number.isFinite));
  const dist = at.map((a) => at.map((b) => Math.hypot(a[1] - b[1], a[2] - b[2])));
  const far = (route: readonly number[]) => {
    let from = 0, time = 0, load = 0, d = 0;
    for (const j of route) {
      const to = j + 1;
      const c = at[to];
      d += dist[from][to];
      time = Math.max(time + dist[from][to], c[4]);
      load += c[3];
      if (time > c[5] || load > room) return Infinity;
      time += c[6];
      from = to;
    }
    return time + dist[from][0] > at[0][5] ? Infinity : d + dist[from][0];
  };
  const began = performance.now();
  const plan = solve({
    jobs: at.length - 1, vehicles,
    cost: (_, route) => (route.length ? 1000 + far(route) : 0),
    skip: () => 1e5,
    near: (a, b) => dist[a + 1][b + 1] + 0.2 * Math.abs(at[a + 1][4] - at[b + 1][4]),
  }, [], +rounds);
  const ms = performance.now() - began;
  const used = plan.routes.filter((r) => r.length);
  const d = used.reduce((s, r) => s + far(r), 0);
  const b = best.get(name)!;
  sum.cars += used.length; sum.bestCars += b.cars; sum.far += d; sum.bestFar += b.far; sum.ms += ms; sum.left += plan.left.length;
  console.log(`${name.padEnd(6)} ${String(used.length).padStart(2)} vehicles (best ${b.cars})  ${d.toFixed(2).padStart(8)} (best ${b.far.toFixed(2)})  ${(ms / 1000).toFixed(1)}s${plan.left.length ? `  ${plan.left.length} LEFT OUT` : ""}`);
}
console.log(`\n${files.length} problems, ${sum.left} customers left out
vehicles ${sum.cars} against ${sum.bestCars} best known (+${(100 * (sum.cars / sum.bestCars - 1)).toFixed(1)}%)
distance ${sum.far.toFixed(0)} against ${sum.bestFar.toFixed(0)} best known (${(100 * (sum.far / sum.bestFar - 1)).toFixed(1)}%)
${(sum.ms / files.length / 1000).toFixed(1)}s each`);
