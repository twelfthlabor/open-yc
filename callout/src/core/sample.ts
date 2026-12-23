import { KINDS } from "./intake.ts";
import { randomFrom } from "./solve.ts";
import { RATES, type Day, type Job, type Past, type Place, type Tech } from "./types.ts";

// ZIP codes around Sacramento, California, with their Census centres.
export const TOWN: [string, number, number][] = [
  ["95605", 38.594, -121.54], ["95608", 38.627, -121.331], ["95610", 38.695, -121.272], ["95621", 38.695, -121.309], ["95624", 38.434, -121.306],
  ["95626", 38.734, -121.489], ["95628", 38.652, -121.254], ["95630", 38.663, -121.14], ["95639", 38.409, -121.495], ["95652", 38.663, -121.401],
  ["95655", 38.549, -121.279], ["95660", 38.679, -121.38], ["95661", 38.741, -121.249], ["95662", 38.689, -121.218], ["95670", 38.604, -121.28],
  ["95671", 38.694, -121.154], ["95673", 38.691, -121.466], ["95678", 38.765, -121.288], ["95691", 38.628, -121.593], ["95742", 38.562, -121.205],
  ["95746", 38.747, -121.166], ["95747", 38.778, -121.369], ["95758", 38.43, -121.445], ["95811", 38.594, -121.482], ["95814", 38.581, -121.496],
  ["95815", 38.606, -121.445], ["95816", 38.575, -121.465], ["95817", 38.551, -121.457], ["95818", 38.554, -121.497], ["95819", 38.567, -121.438],
  ["95820", 38.535, -121.444], ["95821", 38.626, -121.385], ["95822", 38.513, -121.494], ["95823", 38.475, -121.443], ["95824", 38.517, -121.441],
  ["95825", 38.592, -121.408], ["95826", 38.544, -121.378], ["95827", 38.548, -121.327], ["95828", 38.489, -121.396], ["95829", 38.49, -121.323],
  ["95830", 38.491, -121.284], ["95831", 38.496, -121.53], ["95832", 38.447, -121.496], ["95833", 38.619, -121.518], ["95834", 38.635, -121.519],
  ["95835", 38.668, -121.526], ["95837", 38.694, -121.599], ["95838", 38.646, -121.445], ["95841", 38.66, -121.348], ["95842", 38.687, -121.349],
  ["95843", 38.715, -121.364], ["95864", 38.584, -121.376],
];

const PEOPLE: [string, string[], number][] = [
  ["Ana Whitlock", ["plumbing", "drains"], 1.35], ["Ben Oduya", ["plumbing", "drains"], 0.9], ["Carla Reyes", ["heating", "cooling"], 1.25],
  ["Dev Patel", ["heating", "cooling", "electrical"], 1], ["Eli Novak", ["plumbing"], 0.75], ["Faye Lindqvist", ["electrical", "cooling"], 1.15],
  ["Gus Marchetti", ["drains", "plumbing"], 1.05], ["Hana Sato", ["heating", "plumbing"], 1.1],
];
const CUSTOMERS = ["R. Alvarez", "T. Brandt", "K. Chowdhury", "M. Doyle", "J. Eze", "L. Fontaine", "P. Granger", "S. Haddad", "W. Ito", "N. Jansen", "C. Kowalski", "D. Laurent", "B. Mbeki", "A. Nilsen", "G. Ortega", "H. Pruitt", "E. Quist", "F. Romano", "V. Sorensen", "I. Tran", "O. Ueda", "Y. Vance", "Z. Wexler", "Q. Yusuf"];
const NOTES: Record<string, string> = {
  "Burst pipe": "Pipe split under the kitchen sink, water shut off at the street.", "Sewer backup": "Sewage coming up in the downstairs shower.",
  "Water heater": "No hot water since last night.", "No heat": "Furnace runs but the air is cold.", "No cooling": "AC is blowing warm air.",
  "Drain clog": "Slow drain in the hall bathroom.", "Toilet repair": "Toilet keeps running.", Leak: "Drip under the bathroom sink.",
  "Panel or outlet": "Kitchen outlets dead, breaker trips again when reset.", "Tune-up": "Yearly furnace check-up.",
};
/** How often each kind of job turns into a sale and for how much, before the technician makes a difference. Made up. */
const ODDS: Record<string, [number, number]> = {
  "Burst pipe": [0.85, 900], "Sewer backup": [0.7, 1400], "Water heater": [0.6, 700], "No heat": [0.6, 650], "No cooling": [0.55, 700],
  "Drain clog": [0.85, 260], "Toilet repair": [0.8, 240], Leak: [0.75, 320], "Panel or outlet": [0.65, 780], "Tune-up": [0.95, 140],
};

/** A made-up shop and one of its days. `truth` is what really decides a sale, which the planner never sees. */
export function makeShop(seed: number, { techs = 8, jobs = 24, past = 900 } = {}) {
  const random = randomFrom(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
  const kinds = KINDS.filter((k) => ODDS[k.type]);
  const spot = (): { zip: string; place: Place } => { const [zip, lat, lng] = pick(TOWN); return { zip, place: { lat, lng } }; };

  const people = PEOPLE.slice(0, techs);
  const crew: Tech[] = people.map(([name, skills], i) => {
    const { zip, place } = spot();
    const start = i % 4 === 3 ? 600 : 480;
    return { id: `t${i + 1}`, name, skills, zip, home: place, start, end: start + 540 };
  });
  // A few people are better at one kind of job than at the rest.
  const knack = new Map(people.flatMap(([name]) => kinds.map((k) => [`${name}|${k.type}`, 0.8 + 0.4 * random()] as const)));
  const truth = (tech: string, type: string, age?: number) => {
    const [rate, ticket] = ODDS[type];
    const old = KINDS.find((k) => k.type === type)!.aged && age !== undefined && age >= 10;
    const skill = people.find(([n]) => n === tech)![2] * knack.get(`${tech}|${type}`)!;
    return { rate: Math.min(0.97, rate * (old ? 0.8 : 1) * (0.6 + 0.4 * skill)), ticket: ticket * (old ? 5 : 1) * (0.7 + 0.3 * skill) };
  };
  const ageOf = (aged?: boolean) => (aged ? 1 + Math.floor(random() * 18) : undefined);

  const history: Past[] = Array.from({ length: past }, () => {
    const kind = pick(kinds);
    const able = people.filter(([, skills]) => skills.includes(kind.skill));
    const [tech] = pick(able.length ? able : people);
    const age = ageOf(kind.aged);
    const { rate, ticket } = truth(tech, kind.type, age);
    const sold = random() < rate;
    return { tech, type: kind.type, sold, amount: sold ? Math.round(ticket * (0.6 + 0.8 * random())) : 0, age };
  });

  const doable = kinds.filter((k) => people.some(([, skills]) => skills.includes(k.skill)));
  const booked: Job[] = Array.from({ length: jobs }, (_, i) => {
    const kind = pick(doable);
    const { zip, place } = spot();
    const urgent = /Burst|Sewer/.test(kind.type) || (kind.type === "No heat" && random() < 0.5);
    const [from, to] = urgent ? pick([[480, 600], [540, 660]]) : pick([[480, 600], [480, 720], [600, 720], [720, 840], [780, 960], [840, 1020]]);
    return {
      id: `j${i + 1}`, customer: CUSTOMERS[i % CUSTOMERS.length], phone: `(916) 555-01${String(i + 10).padStart(2, "0")}`, zip, place, type: kind.type, skill: kind.skill,
      priority: urgent ? "urgent" : kind.type === "Tune-up" ? "flexible" : "normal", from, to, minutes: kind.minutes, age: ageOf(kind.aged), notes: NOTES[kind.type], status: "open",
    };
  });
  const day: Day = { shop: "Riverbend Home Services", sample: true, techs: crew, jobs: booked, history, rates: RATES, routes: {}, now: 450 };
  return { day, truth };
}

/** The day the app opens with: one booking has something wrong with it and one belongs to someone the customer knows. */
export function sampleDay(): Day {
  const { day } = makeShop(11);
  const jobs = day.jobs.map((j) => ({ ...j }));
  const heater = jobs.find((j) => j.type === "Water heater") ?? jobs.find((j) => j.age !== undefined)!;
  heater.age = undefined;
  const leak = jobs.find((j) => j.type === "Leak") ?? jobs[3];
  leak.notes = "Kitchen drain is backing up into the dishwasher.";
  const again = jobs.find((j) => j.skill === "electrical") ?? jobs[5];
  again.knows = "Dev Patel";
  again.notes += " Dev quoted this last week.";
  return { ...day, jobs };
}
