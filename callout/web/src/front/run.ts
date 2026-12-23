import { editTech } from "../../../src/core/day.ts";
import { schedule, type Stop } from "../../../src/core/plan.ts";
import type { Day, Place } from "../../../src/core/types.ts";

/** A day being played: the board as it was last planned, and the drives already behind it. */
export interface Run {
  day: Day;
  since: number;
  /** Minutes on the road to jobs that have begun, which the planner no longer counts. */
  drives: Record<string, number>;
}

export interface Whereabouts {
  doing: "off" | "waiting" | "driving" | "working" | "finished";
  from: Place;
  to: Place;
  /** How far along the way, 0 to 1. */
  along: number;
  stop?: Stop;
}

export function stopsOf({ day, since, drives }: Run): Record<string, Stop[]> {
  const { stops } = schedule(day, since);
  return Object.fromEntries(Object.entries(stops).map(([tech, list]) =>
    [tech, list.map((s) => ({ ...s, drive: drives[s.job] ?? s.drive }))]));
}

export function where(day: Day, stops: Record<string, Stop[]>, tech: string, t: number): Whereabouts {
  const who = day.techs.find((x) => x.id === tech)!;
  let at = who.home;
  const still = (doing: Whereabouts["doing"], stop?: Stop): Whereabouts => ({ doing, from: at, to: at, along: 0, stop });
  if (who.out) return still("off");
  for (const stop of stops[tech]) {
    const place = day.jobs.find((j) => j.id === stop.job)!.place!;
    if (t < stop.start - stop.drive) return still("waiting", stop);
    if (t < stop.start) return { doing: "driving", from: at, to: place, along: 1 - (stop.start - t) / stop.drive, stop };
    at = place;
    if (t < stop.end) return still("working", stop);
  }
  return still("finished");
}

/** The day as it stands at `t`, less anyone who goes home. What is done stays done, and a van already on the road keeps going. */
export function catchUp(run: Run, t: number, tech?: string): Run {
  const stops = stopsOf(run);
  const drives = { ...run.drives };
  const jobs = new Map(run.day.jobs.map((j) => [j.id, j]));
  for (const [who, list] of Object.entries(stops)) {
    for (const s of list) {
      const job = jobs.get(s.job)!;
      if (s.end <= t) jobs.set(s.job, { ...job, status: "done", began: s.start, ended: s.end });
      else if (who === tech) jobs.set(s.job, { ...job, status: "open", began: undefined });
      else if (s.start - s.drive <= t) jobs.set(s.job, { ...job, status: "working", began: s.start });
      else continue;
      drives[s.job] = s.drive;
      if (who === tech && s.end > t) delete drives[s.job];
    }
  }
  const day = { ...run.day, jobs: [...jobs.values()] };
  return { day: tech ? editTech(day, tech, { out: true }) : day, since: t, drives };
}
