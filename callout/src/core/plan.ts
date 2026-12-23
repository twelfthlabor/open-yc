import { driveMinutes } from "./drive.ts";
import { solve } from "./solve.ts";
import { showTime } from "./time.ts";
import type { Day, Job, Tech } from "./types.ts";
import { learn, worth, type Odds } from "./value.ts";

/** Dollars, except where a rate says otherwise. These only have to be right against each other. */
const URGENT_WAIT = 1; // a minute an urgent customer waits past the start of their window
const LATE_AT_ALL = 25;
const MOVED = 40; // changing who goes, once someone is down for it
const KNOWN = 200; // sending back whoever the customer already met
const LEFT = { urgent: 3000, normal: 400, flexible: 60 } as const;
const STOOD_UP = 100; // a customer who is on a route nobody will drive
const WORTH_SAYING = 20;
/** Past this the customer has to be called anyway, so the planner won't call it a plan. */
export const TOO_LATE = 120;

export interface Stop {
  job: string;
  drive: number;
  start: number;
  end: number;
  late: number;
  sales: number;
}

export interface Totals { drive: number; late: number; overtime: number; sales: number; placed: number }

export interface Move { job: string; from: string | null; to: string | null; why: string }

/** Changes that only make sense together. Applying one suggestion never affects what another is worth. */
export interface Suggestion {
  id: string;
  moves: Move[];
  routes: Record<string, string[]>;
  gain: number;
  before: Totals;
  after: Totals;
}

export interface Candidate {
  tech: string;
  /** Why this person can't go. */
  no?: string;
  start: number;
  drive: number;
  late: number;
  overtime: number;
  odds: Odds;
  /** What sending them costs the day, less what they are likely to sell. Lower is better. */
  cost: number;
  at: number;
}

const ZERO: Totals = { drive: 0, late: 0, overtime: 0, sales: 0, placed: 0 };
const settled = (job: Job) => job.status === "done" || job.status === "working";

export function clock(day: Day): number {
  if (day.now !== "clock") return day.now;
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

/** Everything about a day that doesn't change while a plan is being made. */
export function desk(day: Day, now = clock(day)) {
  const { techs, rates } = day;
  const odds = learn(day.history);
  const jobs = day.jobs.filter((j) => j.status !== "canceled" && j.place);
  const index = new Map(jobs.map((j, i) => [j.id, i]));
  const place = [...jobs.map((j) => j.place!), ...techs.map((t) => t.home)];
  const road = place.map((a) => place.map((b) => driveMinutes(a, b, rates.milesPerHour)));
  const home = (v: number) => jobs.length + v;
  const chance = techs.map((t) => jobs.map((j) => odds(t.name, j.type, j.age)));
  const sales = chance.map((row) => row.map(worth));
  const owner = jobs.map((j) => techs.findIndex((t) => day.routes[t.id]?.includes(j.id)));
  const knows = jobs.map((j) => (j.knows ? techs.findIndex((t) => t.name.toLowerCase() === j.knows!.toLowerCase()) : -1));
  const held = jobs.map((j, i) => j.pinned === true && owner[i] >= 0 && !techs[owner[i]].out);
  const able = techs.map((t) => jobs.map((j) => t.skills.includes(j.skill)));

  const routes = techs.map((t) => {
    const ids = (day.routes[t.id] ?? []).flatMap((id) => index.get(id) ?? []);
    return [...ids.filter((j) => settled(jobs[j])), ...ids.filter((j) => !settled(jobs[j]))];
  });
  const fixed = routes.map((r) => r.filter((j) => settled(jobs[j])).length);

  /** Drives a route in order. Returns its cost, and fills in the stops when asked. */
  function walk(v: number, route: readonly number[], stops?: Stop[], totals?: Totals): number {
    const tech = techs[v];
    let at = home(v);
    let time = Math.max(tech.start, now);
    let cost = 0;
    let possible = true;
    let last = 0;
    for (const j of route) {
      const job = jobs[j];
      let drive = road[at][j];
      let start: number;
      let late = 0;
      if (settled(job)) {
        start = job.began ?? job.from;
        const end = job.status === "done" ? job.ended ?? start + job.minutes : Math.max(start + job.minutes, now);
        time = Math.max(end, now);
        last = end;
        drive = 0;
        stops?.push({ job: job.id, drive, start, end, late, sales: sales[v][j] });
      } else {
        const hold = held[j] && owner[j] === v;
        start = Math.max(time + drive, job.from);
        late = Math.max(0, start - job.to);
        if (!hold && (tech.out || !able[v][j] || late > TOO_LATE || start >= tech.end || held[j])) possible = false;
        cost += (drive * rates.driveHour) / 60 - sales[v][j];
        if (late) cost += LATE_AT_ALL + (late * rates.lateHour * (job.priority === "urgent" ? 3 : 1)) / 60;
        if (job.priority === "urgent") cost += (start - Math.max(job.from, now)) * URGENT_WAIT;
        if (owner[j] >= 0 && owner[j] !== v) cost += MOVED;
        if (knows[j] === v) cost -= KNOWN;
        time = last = start + job.minutes;
        stops?.push({ job: job.id, drive, start, end: time, late, sales: sales[v][j] });
      }
      if (totals) {
        totals.drive += drive;
        totals.late += late;
        totals.sales += sales[v][j];
        totals.placed++;
      }
      at = j;
    }
    const overtime = Math.max(0, last - tech.end);
    if (totals) totals.overtime += overtime;
    cost += (overtime * rates.overtimeHour) / 60;
    // The way home counts, or the last job of the day would always look close.
    if (route.length > fixed[v]) cost += (road[at][home(v)] * rates.driveHour) / 60;
    return possible ? cost : Infinity;
  }

  /** No other job is worth taking a held one off the board. */
  const skip = (j: number) => (held[j] ? 1e6 : LEFT[jobs[j].priority] + worth(odds("", jobs[j].type, jobs[j].age)));

  /** The board as it stands, less the jobs that can no longer be done where they are. */
  function standing(): number[][] {
    return routes.map((route, v) => {
      const kept = route.slice(0, fixed[v]);
      for (const j of route.slice(fixed[v])) if (walk(v, [...kept, j]) < Infinity) kept.push(j);
      return kept;
    });
  }

  const near = (a: number, b: number) => road[a][b] + 0.3 * Math.abs(jobs[a].from - jobs[b].from) + (jobs[a].skill === jobs[b].skill ? 0 : 10);
  return { day, now, techs, jobs, index, routes, fixed, walk, skip, standing, near, chance, odds, owner, able };
}

export type Desk = ReturnType<typeof desk>;

/** When each stop on each route happens, as the board stands. */
export function schedule(day: Day, now = clock(day)): { stops: Record<string, Stop[]>; totals: Totals } {
  const d = desk(day, now);
  const totals = { ...ZERO };
  const stops: Record<string, Stop[]> = {};
  d.techs.forEach((t, v) => {
    d.walk(v, d.routes[v], (stops[t.id] = []), t.out ? undefined : totals);
    // Someone who went home still did what they finished, but nobody is driving to the rest.
    if (t.out) d.walk(v, d.routes[v].slice(0, d.fixed[v]), undefined, totals);
  });
  return { stops, totals };
}

/** Who could take a job, best first, with everyone else's work left as it is. */
export function candidates(day: Day, id: string, now = clock(day)): Candidate[] {
  const free: Day = { ...day, jobs: day.jobs.map((j) => (j.id === id ? { ...j, pinned: false } : j)) };
  const d = desk(free, now);
  const j = d.index.get(id);
  if (j === undefined) return [];
  const { skill } = d.jobs[j];
  return d.techs.map((tech, v): Candidate => {
    const route = d.routes[v].filter((k) => k !== j);
    const tries: { at: number; cost: number; stops: Stop[]; totals: Totals }[] = [];
    for (let at = Math.min(d.fixed[v], route.length); at <= route.length; at++) {
      const stops: Stop[] = [];
      const totals = { ...ZERO };
      tries.push({ at, cost: d.walk(v, route.toSpliced(at, 0, j), stops, totals), stops, totals });
    }
    const base = d.walk(v, route);
    const best = tries.reduce((a, b) => (b.cost < a.cost ? b : a), tries.at(-1)!);
    const stop = best.stops.find((s) => s.job === id)!;
    const no = tech.out ? "off today"
      : !d.able[v][j] ? `doesn't do ${skill}`
      : best.cost < Infinity ? undefined
      : stop.start >= tech.end ? "shift is over by then"
      : stop.late > TOO_LATE ? `can't get there before ${showTime(stop.start)}`
      : "no room without dropping another job";
    return {
      tech: tech.id, no, start: stop.start, drive: stop.drive, late: stop.late, overtime: best.totals.overtime,
      odds: d.chance[v][j], cost: best.cost - (base < Infinity ? base : 0), at: best.at,
    };
  }).sort((a, b) => Number(!!a.no) - Number(!!b.no) || a.cost - b.cost);
}

export const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const percent = (n: number) => `${Math.round(n * 100)}%`;
const first = (tech: Tech) => tech.name.split(" ")[0];

/** Why a job is going to someone, in the dispatcher's words. */
function why(d: Desk, j: number, from: number | null, to: number, stop: Stop, plan: number[][]): string {
  const job = d.jobs[j];
  const tech = d.techs[to];
  const said: string[] = [];
  if (from !== null && from !== to) {
    const old = d.techs[from];
    const stops: Stop[] = [];
    d.walk(from, d.routes[from], stops);
    const was = stops.find((s) => s.job === job.id)!;
    if (old.out) said.push(`${first(old)} is off`);
    else if (was.start >= old.end) said.push(`${first(old)}'s shift ends first`);
    else if (was.late > 0) said.push(`${first(old)} would be ${Math.round(was.late)} min late`);
  }
  if (job.knows?.toLowerCase() === tech.name.toLowerCase()) said.push(`${first(tech)} already knows this customer`);
  const mine = d.chance[to][j];
  const theirs = from !== null && from !== to ? d.chance[from][j] : d.odds("", job.type, job.age);
  if (mine.jobs >= 5 && worth(mine) > worth(theirs) * 1.1) {
    said.push(`sells ${percent(mine.rate)} of these at ${money(mine.ticket)}, against ${percent(theirs.rate)} at ${money(theirs.ticket)} for ${from !== null && from !== to ? first(d.techs[from]) : "the shop"}`);
  }
  if (!said.length && from !== null) {
    const instead = plan[from].filter((k) => d.owner[k] !== from).map((k) => d.jobs[k].customer);
    if (instead.length) said.push(`frees ${first(d.techs[from])} for ${instead.join(" and ")}`);
  }
  said.push(`${Math.round(stop.drive)} min drive, there at ${showTime(stop.start)}${stop.late ? `, ${Math.round(stop.late)} min late` : ""}`);
  const text = said.join("; ");
  return text[0].toUpperCase() + text.slice(1);
}

/** Works out a better board and says what to change, in pieces that can each be taken or left. */
export function suggest(day: Day, now = clock(day), rounds = 1200, seed = 1): Suggestion[] {
  const d = desk(day, now);
  if (!d.jobs.length || !d.techs.length) return [];
  const before = d.standing();
  const plan = solve({ jobs: d.jobs.length, vehicles: d.techs.length, cost: d.walk, skip: d.skip, near: d.near, fixed: d.fixed }, before, rounds, seed);

  const spot = (routes: number[][]) => {
    const at = new Map<number, number>();
    routes.forEach((r, v) => r.forEach((j) => at.set(j, v)));
    return at;
  };
  const was = spot(before);
  const will = spot(plan.routes);
  // Technicians who swap work with each other belong to one suggestion.
  const group = d.techs.map((_, v) => v);
  const root = (v: number): number => (group[v] === v ? v : (group[v] = root(group[v])));
  for (const [j, v] of will) if (d.owner[j] >= 0) group[root(d.owner[j])] = root(v);

  const together = Map.groupBy(d.techs.keys(), root);
  return [...together.values()].flatMap((team): Suggestion[] => {
    const same = (a: number[], b: number[]) => a.length === b.length && a.every((j, i) => j === b[i]);
    const changed = team.filter((v) => !same(d.routes[v], plan.routes[v]));
    if (!changed.length) return [];
    const totals = (routes: number[][]) => {
      const t = { ...ZERO };
      const cost = team.reduce((sum, v) => sum + d.walk(v, routes[v], undefined, t), 0);
      return { t, cost };
    };
    const old = totals(before);
    const next = totals(plan.routes);
    const held = team.flatMap((v) => d.routes[v]);
    const stranded = held.filter((j) => !was.has(j));
    const added = team.flatMap((v) => plan.routes[v]).filter((j) => !was.has(j));
    const dropped = held.filter((j) => !will.has(j));
    const missed = (jobs: number[]) => jobs.reduce((s, j) => s + d.skip(j), 0);
    const gain = old.cost + missed(added) + STOOD_UP * stranded.length - next.cost - missed(dropped.filter((j) => was.has(j)));
    if (gain < WORTH_SAYING) return [];
    const moves: Move[] = team.flatMap((v) => {
      const stops: Stop[] = [];
      d.walk(v, plan.routes[v], stops);
      return plan.routes[v].flatMap((j, i) => {
        const from = d.owner[j] < 0 ? null : d.owner[j];
        return from === v ? [] : [{ job: d.jobs[j].id, from: from === null ? null : d.techs[from].id, to: d.techs[v].id, why: why(d, j, from, v, stops[i], plan.routes) }];
      });
    });
    for (const j of dropped) {
      const why = was.has(j) ? "Makes room for a job that can't wait; call this customer with a new time" : "Nobody else can fit it in; call this customer with a new time";
      moves.push({ job: d.jobs[j].id, from: d.techs[d.owner[j]].id, to: null, why });
    }
    const routes = Object.fromEntries(changed.map((v) => [d.techs[v].id, plan.routes[v].map((j) => d.jobs[j].id)]));
    return [{ id: changed.map((v) => d.techs[v].id).join("+"), moves, routes, gain, before: old.t, after: next.t }];
  }).sort((a, b) => b.gain - a.gain);
}
