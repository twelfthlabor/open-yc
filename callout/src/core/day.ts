import { candidates, clock, type Suggestion } from "./plan.ts";
import { RATES, type Day, type Job, type Past, type Tech } from "./types.ts";

export const emptyDay = (): Day => ({ shop: "", techs: [], jobs: [], history: [], rates: RATES, routes: {}, now: "clock" });

const without = (routes: Day["routes"], id: string): Day["routes"] =>
  Object.fromEntries(Object.entries(routes).map(([t, ids]) => [t, ids.filter((j) => j !== id)]));

export const editJob = (day: Day, id: string, change: Partial<Job>): Day =>
  ({ ...day, jobs: day.jobs.map((j) => (j.id === id ? { ...j, ...change } : j)) });

export const editTech = (day: Day, id: string, change: Partial<Tech>): Day =>
  ({ ...day, techs: day.techs.map((t) => (t.id === id ? { ...t, ...change } : t)) });

export const addJob = (day: Day, job: Job): Day => ({ ...day, jobs: [...day.jobs, job] });

export const ownerOf = (day: Day, id: string): string | null =>
  Object.keys(day.routes).find((t) => day.routes[t].includes(id)) ?? null;

/** Puts a job where it fits best with one technician and holds it there, or takes it off the board. */
export function assign(day: Day, id: string, tech: string | null, now = clock(day)): Day {
  const at = tech === null ? 0 : candidates(day, id, now).find((c) => c.tech === tech)?.at;
  if (at === undefined) return day;
  const routes = without(day.routes, id);
  if (tech !== null) routes[tech] = (routes[tech] ?? []).toSpliced(at, 0, id);
  return editJob({ ...day, routes }, id, { pinned: tech !== null });
}

export function setStatus(day: Day, id: string, status: Job["status"], now = clock(day)): Day {
  const job = day.jobs.find((j) => j.id === id)!;
  const stamp: Partial<Job> = status === "working" ? { began: now, ended: undefined }
    : status === "done" ? { began: job.began ?? now, ended: now } : { began: undefined, ended: undefined };
  const next = editJob(day, id, { status, ...stamp });
  return status === "canceled" ? { ...next, routes: without(next.routes, id) } : next;
}

export const accept = (day: Day, { routes }: Suggestion): Day => ({ ...day, routes: { ...day.routes, ...routes } });

/** Turning a suggestion down holds its jobs where they are, so it isn't made again. */
export function decline(day: Day, { moves }: Suggestion): Day {
  const kept = new Set(moves.filter((m) => m.from !== null).map((m) => m.job));
  return { ...day, jobs: day.jobs.map((j) => (kept.has(j.id) ? { ...j, pinned: true } : j)) };
}

/** A day someone saved earlier, or null if it isn't one. Anything may be in storage or in a file. */
export function readDay(text: string): Day | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  const is = (o: unknown, shape: Record<string, string>): boolean =>
    typeof o === "object" && o !== null && Object.entries(shape).every(([k, t]) => {
      const v = (o as Record<string, unknown>)[k];
      return t.endsWith("?") && v === undefined ? true : t.startsWith("list") ? Array.isArray(v) : typeof v === t.replace("?", "") && (typeof v !== "number" || Number.isFinite(v));
    });
  const place = { lat: "number", lng: "number" };
  const day = raw as Day;
  const strings = (l: unknown[]) => l.every((s) => typeof s === "string");
  if (!is(raw, { shop: "string", techs: "list", jobs: "list", history: "list", rates: "object", routes: "object" })) return null;
  if (day.now !== "clock" && typeof day.now !== "number") return null;
  if (!is(day.rates, { driveHour: "number", lateHour: "number", overtimeHour: "number", milesPerHour: "number" })) return null;
  if (!day.techs.every((t) => is(t, { id: "string", name: "string", skills: "list", zip: "string", start: "number", end: "number", out: "boolean?" }) && is(t.home, place) && strings(t.skills))) return null;
  if (!day.jobs.every((j) => is(j, { id: "string", customer: "string", phone: "string", zip: "string", type: "string", skill: "string", priority: "string", from: "number", to: "number", minutes: "number", notes: "string", status: "string", age: "number?", knows: "string?" }) && (j.place === undefined || is(j.place, place))
    && ["open", "working", "done", "canceled"].includes(j.status) && ["urgent", "normal", "flexible"].includes(j.priority))) return null;
  if (!day.history.every((h: Past) => is(h, { tech: "string", type: "string", sold: "boolean", amount: "number", age: "number?" }))) return null;
  if (!Object.values(day.routes).every((r) => Array.isArray(r) && strings(r))) return null;
  return day;
}
