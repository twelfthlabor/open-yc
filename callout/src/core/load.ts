import { readCsv, writeCsv } from "./csv.ts";
import { zipOf } from "./drive.ts";
import { KINDS } from "./intake.ts";
import { schedule } from "./plan.ts";
import { readTime, readWindow, showTime } from "./time.ts";
import type { Day, Job, Past, Place, Priority, Tech } from "./types.ts";

export interface Loaded<T> { rows: T[]; problems: string[] }

type Row = Record<string, string>;
export const newId = () => crypto.randomUUID().slice(0, 8);

/** The first of these columns that has something in it. Shops' systems name the same column differently. */
const pick = (row: Row, ...names: string[]) => names.map((n) => row[n]).find(Boolean) ?? "";
const list = (text: string) => text.toLowerCase().split(/[;,/|]/).map((s) => s.trim()).filter(Boolean);
const number = (text: string) => { const n = parseFloat(text.replace(/[$,\s]/g, "")); return Number.isFinite(n) ? n : undefined; };
const NAMES = ["technician", "tech", "assigned technician", "assigned to", "employee", "name", "technician name", "sold by"];

/** Goes through the rows, keeping the good ones and saying what was wrong with the rest. */
function each<T>(text: string, read: (row: Row) => T | string): Loaded<T> {
  const rows: T[] = [];
  const problems: string[] = [];
  readCsv(text).forEach((row, i) => {
    const got = read(row);
    if (typeof got === "string") problems.push(`Row ${i + 2}: ${got}`);
    else rows.push(got);
  });
  if (!rows.length && !problems.length) problems.push("The file has no rows.");
  return { rows, problems };
}

export function readTechs(text: string, zips: Map<string, Place>): Loaded<Tech> {
  return each(text, (row) => {
    const name = pick(row, ...NAMES, "full name");
    const zip = zipOf(pick(row, "zip", "zip code", "home zip", "postal code", "address"));
    const skills = list(pick(row, "skills", "skill", "trades", "trade", "business unit"));
    const hours = pick(row, "hours", "shift");
    const [start, end] = hours ? readWindow(hours) ?? [null, null] : [readTime(pick(row, "start", "shift start") || "8am"), readTime(pick(row, "end", "shift end") || "5pm")];
    if (!name) return "there's no name.";
    if (!skills.length) return `${name} has no skills.`;
    if (!zips.has(zip)) return `${name} has no ZIP code I know${zip ? ` (${zip})` : ""}.`;
    if (start === null || end === null || end <= start) return `${name}'s hours don't make sense. Write them like 8:00 AM and 5:00 PM.`;
    return { id: newId(), name, skills, zip, home: zips.get(zip)!, start, end };
  });
}

export function readJobs(text: string, zips: Map<string, Place>): Loaded<Job> {
  return each(text, (row) => {
    const customer = pick(row, "customer", "customer name", "client", "client name", "name");
    const type = pick(row, "type", "job type", "service", "service type", "description", "job description");
    if (!customer) return "there's no customer.";
    if (!type) return `${customer} has no job type.`;
    const kind = KINDS.find((k) => k.type.toLowerCase() === type.toLowerCase()) ?? KINDS.find((k) => k.words.test(type));
    const skill = pick(row, "skill", "trade", "business unit").toLowerCase() || kind?.skill;
    if (!skill) return `${customer}'s ${type} needs a skill column to say who can do it.`;
    const window = pick(row, "window", "arrival window", "time window");
    const span = window ? readWindow(window) : [readTime(pick(row, "from", "window start", "arrival start", "start time", "start") || "8am"), readTime(pick(row, "to", "window end", "arrival end", "end time", "end") || "5pm")];
    if (!span || span[0] === null || span[1] === null || span[1] < span[0]) return `${customer}'s arrival window doesn't make sense. Write it like 8am-12pm.`;
    const zip = zipOf(pick(row, "zip", "zip code", "postal code", "address", "service address"));
    const asked = pick(row, "priority", "urgency").toLowerCase();
    const priority: Priority = /urgent|emergency|high/.test(asked) ? "urgent" : /flex|low/.test(asked) ? "flexible" : "normal";
    return {
      id: newId(), customer, phone: pick(row, "phone", "phone number", "mobile"), zip, place: zips.get(zip), type, skill, priority,
      from: span[0], to: span[1], minutes: number(pick(row, "minutes", "duration", "duration minutes")) || kind?.minutes || 90,
      age: number(pick(row, "equipment age", "age")), notes: pick(row, "notes", "summary", "call notes"), status: "open",
      knows: pick(row, "technician", "sold by", "preferred technician") || undefined,
    };
  });
}

export function readHistory(text: string): Loaded<Past> {
  return each(text, (row) => {
    const tech = pick(row, ...NAMES);
    const type = pick(row, "type", "job type", "service", "service type");
    if (!tech || !type) return "it needs a technician and a job type.";
    const amount = number(pick(row, "amount", "total", "invoice total", "revenue", "sale", "job total")) ?? 0;
    const sold = pick(row, "sold", "converted", "closed", "won");
    return { tech, type, amount, sold: sold ? /^(?:y|yes|true|1|sold|won|closed|converted)$/i.test(sold) : amount > 0, age: number(pick(row, "equipment age", "age")) };
  });
}

/** The day's plan, one row per job, for the shop's own system. */
export function writePlan(day: Day, now?: number): string {
  const { stops } = schedule(day, now);
  const rows: (string | number)[][] = [["Technician", "Order", "Arrive", "Finish", "Customer", "Phone", "ZIP", "Job type", "Window", "Notes"]];
  const row = (j: Job) => [j.customer, j.phone, j.zip, j.type, `${showTime(j.from)} - ${showTime(j.to)}`, j.notes];
  const byId = new Map(day.jobs.map((j) => [j.id, j]));
  const done = new Set<string>();
  for (const tech of day.techs) {
    stops[tech.id].forEach((s, i) => { done.add(s.job); rows.push([tech.name, i + 1, showTime(s.start), showTime(s.end), ...row(byId.get(s.job)!)]); });
  }
  for (const j of day.jobs) if (j.status !== "canceled" && !done.has(j.id)) rows.push(["", "", "", "", ...row(j)]);
  return writeCsv(rows);
}
