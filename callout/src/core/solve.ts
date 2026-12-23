/** Puts jobs on routes: insert each where it costs least, then keep pulling some out and putting them back better. */

export interface Problem {
  jobs: number;
  vehicles: number;
  /** What a vehicle doing these jobs in this order costs. Infinity when it can't. */
  cost(vehicle: number, route: readonly number[]): number;
  /** What leaving a job out costs. */
  skip(job: number): number;
  /** How alike two jobs are: smaller is closer. Alike jobs are pulled out together. */
  near(a: number, b: number): number;
  /** How many jobs at the front of each route may not move. */
  fixed?: readonly number[];
}

export interface Plan {
  routes: number[][];
  left: number[];
  cost: number;
}

/** The same seed always gives the same plan (mulberry32). */
export function randomFrom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function solve(problem: Problem, start: readonly (readonly number[])[], rounds = 1500, seed = 1): Plan {
  const random = randomFrom(seed);
  const below = (n: number) => Math.floor(random() * n);
  const { vehicles } = problem;
  const fixed = (v: number) => problem.fixed?.[v] ?? 0;

  let routes = Array.from({ length: vehicles }, (_, v) => [...(start[v] ?? [])]);
  let costs = routes.map((route, v) => problem.cost(v, route));
  const placed = new Set(routes.flat());
  let left = Array.from({ length: problem.jobs }, (_, j) => j).filter((j) => !placed.has(j));

  const total = () => costs.reduce((a, b) => a + b, 0) + left.reduce((a, j) => a + problem.skip(j), 0);

  /** The cheapest place for a job on one route. */
  const cheapest = (job: number, v: number): { more: number; at: number } => {
    const route = routes[v];
    let more = Infinity;
    let at = -1;
    const trial = [...route.slice(0, fixed(v)), job, ...route.slice(fixed(v))];
    for (let p = fixed(v); p <= route.length; p++) {
      const cost = problem.cost(v, trial) - costs[v];
      if (cost < more) [more, at] = [cost, p];
      if (p < route.length) [trial[p], trial[p + 1]] = [trial[p + 1], trial[p]];
    }
    return { more, at };
  };

  const insertAll = (jobs: number[], noise: number) => {
    const waiting = new Set(jobs);
    const options = new Map(jobs.map((j) => [j, routes.map((_, v) => cheapest(j, v))]));
    const regret = random() < 0.5;
    while (waiting.size) {
      let pick = -1;
      let to = -1;
      let score = -Infinity;
      for (const j of waiting) {
        const skip = problem.skip(j);
        let best = skip;
        let next = skip;
        let where = -1;
        options.get(j)!.forEach(({ more }, v) => {
          const cost = noise && more < Infinity ? more + Math.abs(more) * noise * random() : more;
          if (cost < best) [next, best, where] = [best, cost, v];
          else if (cost < next) next = cost;
        });
        if (where < 0) continue;
        const s = regret ? next - best : skip - best;
        if (s > score) [score, pick, to] = [s, j, where];
      }
      if (pick < 0) break;
      const { more, at } = options.get(pick)![to];
      routes[to] = routes[to].toSpliced(at, 0, pick);
      costs[to] += more;
      waiting.delete(pick);
      for (const j of waiting) options.get(j)![to] = cheapest(j, to);
    }
    left = [...waiting];
  };

  insertAll(left, 0);
  let cost = total();
  let best: Plan = { routes, left, cost };

  const movable = () => routes.flatMap((route, v) => route.slice(fixed(v)));
  if (!movable().length) return best;
  // How much worse a plan may be and still be worked on, falling to nothing by the end.
  const swing = (movable().reduce((sum, j) => {
    const v = routes.findIndex((route) => route.includes(j));
    return sum + Math.abs(costs[v] - problem.cost(v, routes[v].filter((k) => k !== j)));
  }, 0) / movable().length) * 0.3;

  for (let round = 0; round < rounds; round++) {
    const before = { routes, costs, left, cost };
    routes = [...routes];
    costs = [...costs];
    const all = movable();
    const many = Math.min(all.length, 2 + below(Math.max(3, Math.min(30, Math.ceil(all.length * 0.35)))));
    let out: Set<number>;
    const kind = random();
    if (kind < 0.55) {
      const first = left.length && random() < 0.3 ? left[below(left.length)] : all[below(all.length)];
      const alike = all.map((j) => ({ j, d: problem.near(first, j) * (1 + 0.6 * random()) })).sort((a, b) => a.d - b.d);
      out = new Set(alike.slice(0, many).map(({ j }) => j));
    } else if (kind < 0.8) {
      const busy = routes.map((_, v) => v).filter((v) => routes[v].length > fixed(v));
      const v = busy.sort((a, b) => routes[a].length - routes[b].length)[Math.floor(random() ** 2 * busy.length)];
      out = new Set(routes[v].slice(fixed(v)));
    } else {
      out = new Set(Array.from({ length: many }, () => all[below(all.length)]));
    }
    routes.forEach((route, v) => {
      if (!route.some((j) => out.has(j))) return;
      routes[v] = route.filter((j) => !out.has(j));
      costs[v] = problem.cost(v, routes[v]);
    });
    insertAll([...left, ...out], random() < 0.5 ? 0.15 : 0);
    cost = total();
    if (cost < best.cost - 1e-6) best = { routes, left, cost };
    if (cost > best.cost + swing * (1 - round / rounds)) ({ routes, costs, left, cost } = before);
  }
  return best;
}
