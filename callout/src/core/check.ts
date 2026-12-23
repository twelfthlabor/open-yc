import { ageIn, DANGER, kindsIn } from "./intake.ts";
import { money } from "./plan.ts";
import { showTime } from "./time.ts";
import type { Day, Job } from "./types.ts";
import { learn, OLD, worth } from "./value.ts";

export interface Problem {
  /** "stop" means it can't be sent as it is; "ask" means it is worth a call first. */
  level: "stop" | "ask";
  text: string;
}

/** What is wrong with a booking, or missing from it, before anyone drives to it. */
export function check(day: Day, job: Job, now: number): Problem[] {
  if (job.status !== "open") return [];
  const found: Problem[] = [];
  const say = (level: Problem["level"], text: string) => found.push({ level, text });
  if (DANGER.test(job.notes)) say("ask", "This may be dangerous. Make sure the customer is out of the house and has called 911 or the gas company.");
  if (!job.zip) say("stop", "There's no ZIP code, so no drive can be worked out.");
  else if (!job.place) say("stop", `${job.zip} isn't a ZIP code on the Census list. Check it with the customer.`);
  const able = day.techs.filter((t) => t.skills.includes(job.skill));
  if (!able.length) say("stop", `Nobody here does ${job.skill}.`);
  else if (able.every((t) => t.out)) say("stop", `Everyone who does ${job.skill} is off.`);
  if (job.to < now) say("ask", `The window closed at ${showTime(job.to)}. Call with a new time.`);
  const fits = kindsIn(job.notes);
  if (fits.length && !fits.some((k) => k.skill === job.skill)) say("ask", `Booked as ${job.type.toLowerCase()}, but the notes sound like ${fits[0].type.toLowerCase()}, which needs ${fits[0].skill}.`);
  const noted = ageIn(job.notes);
  if (job.age !== undefined && noted !== undefined && Math.abs(noted - job.age) > 1) say("ask", `The booking says ${job.age} years old and the notes say ${noted}.`);
  if (job.age === undefined) {
    // Only worth a question when the answer would change who is worth sending.
    const odds = learn(day.history);
    const [young, old] = [worth(odds("", job.type, 0)), worth(odds("", job.type, OLD))];
    if (Math.max(young, old) > 1.5 * Math.min(young, old) && Math.max(young, old) - Math.min(young, old) > 100) {
      say("ask", `Ask how old the equipment is. These bring in about ${money(old)} at ${OLD} years or more, and ${money(young)} before that.`);
    }
  }
  const twin = day.jobs.find((j) => j.id !== job.id && j.status !== "canceled" && j.type === job.type && j.zip === job.zip
    && (j.phone && job.phone ? j.phone === job.phone : j.customer.trim().toLowerCase() === job.customer.trim().toLowerCase()));
  if (twin) say("ask", "The same customer is down twice for the same thing.");
  return found;
}
