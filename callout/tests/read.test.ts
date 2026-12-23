import { describe, expect, it } from "vitest";
import { check } from "../src/core/check.ts";
import { readCsv, writeCsv } from "../src/core/csv.ts";
import { readDay } from "../src/core/day.ts";
import { miles, readZips } from "../src/core/drive.ts";
import { ageIn, hear } from "../src/core/intake.ts";
import { readHistory, readJobs, readTechs, writePlan } from "../src/core/load.ts";
import { sampleDay } from "../src/core/sample.ts";
import { readTime, readWindow } from "../src/core/time.ts";
import { learn } from "../src/core/value.ts";

const zips = readZips("95814 38.580 -121.494\n95630 38.671 -121.151\n");

describe("times", () => {
  it.each([["8:30 AM", 510], ["2pm", 840], ["14:00", 840], ["12 am", 0], ["12:15 pm", 735], ["25:00", null], ["soon", null]])("%s", (text, minutes) => expect(readTime(text)).toBe(minutes));
  it.each([["8am-12pm", [480, 720]], ["8-10", [480, 600]], ["1 to 3 pm", [780, 900]], ["10-2", [600, 840]], ["11-1pm", [660, 780]], ["08:00–10:00", [480, 600]], ["3pm-1pm", null], ["all day", null]])("%s", (text, window) => expect(readWindow(text)).toEqual(window));
});

describe("CSV", () => {
  it("reads quotes, line breaks and tabs", () => {
    expect(readCsv('\uFEFFName,Job Type\r\n"Li, A","say ""hi""\nthere"\r\n\r\n')).toEqual([{ name: "Li, A", "job type": 'say "hi"\nthere' }]);
    expect(readCsv("Name\tZIP\nAna\t95814")).toEqual([{ name: "Ana", zip: "95814" }]);
  });
  it("doesn't let a cell run as a formula in a spreadsheet", () => {
    expect(writeCsv([["=1+1", "a,b", 3]])).toBe(`'=1+1,"a,b",3\r\n`);
  });
});

describe("files", () => {
  it("reads technicians and says what is wrong with the rest", () => {
    const { rows, problems } = readTechs("Technician,Trades,Home ZIP,Hours\nAna,Plumbing; Drains,95814,7am-3pm\nBen,,95814,\nCy,Heating,00000,", zips);
    expect(rows).toMatchObject([{ name: "Ana", skills: ["plumbing", "drains"], start: 420, end: 900 }]);
    expect(problems).toEqual(["Row 3: Ben has no skills.", "Row 4: Cy has no ZIP code I know (00000)."]);
  });
  it("reads jobs, filling in what a kind of job usually needs", () => {
    const { rows, problems } = readJobs('Customer Name,Job Type,Service Address,Arrival Window,Priority,Equipment Age\nIto,Water heater,"1 A St, Folsom, CA 95630",8am-12pm,Emergency,12\nEze,Chimney sweep,95814,8-10,,', zips);
    expect(rows).toMatchObject([{ customer: "Ito", skill: "plumbing", minutes: 120, zip: "95630", from: 480, to: 720, priority: "urgent", age: 12 }]);
    expect(problems).toEqual(["Row 3: Eze's Chimney sweep needs a skill column to say who can do it."]);
  });
  it("reads finished jobs, with or without a sold column", () => {
    const { rows } = readHistory('Technician,Job Type,Total,Equipment Age\nAna,Leak,"$1,250.50",\nBen,Leak,0,11');
    expect(rows).toEqual([{ tech: "Ana", type: "Leak", amount: 1250.5, sold: true, age: undefined }, { tech: "Ben", type: "Leak", amount: 0, sold: false, age: 11 }]);
  });
  it("writes every job once", () => {
    const day = sampleDay();
    const rows = readCsv(writePlan({ ...day, routes: { t1: ["j1", "j2"] } }));
    expect(rows).toHaveLength(day.jobs.length);
    expect(rows[0]).toMatchObject({ technician: "Ana Whitlock", order: "1" });
  });
  it("takes back a saved day and refuses anything else", () => {
    const day = sampleDay();
    expect(readDay(JSON.stringify(day))).toEqual(day);
    for (const bad of ["", "[]", "{}", "null", JSON.stringify({ ...day, techs: [{}] }), JSON.stringify({ ...day, routes: { t1: [3] } }), JSON.stringify({ ...day, rates: { driveHour: "60" } })]) expect(readDay(bad)).toBeNull();
  });
});

describe("drive", () => {
  it("measures Sacramento to San Francisco", () => {
    expect(miles({ lat: 38.5816, lng: -121.4944 }, { lat: 37.7749, lng: -122.4194 })).toBeCloseTo(75, 0);
  });
});

describe("learn", () => {
  const rows = (tech: string, n: number, sold: number, age?: number) => Array.from({ length: n }, (_, i) => ({ tech, type: "Water heater", sold: i < sold, amount: i < sold ? (age! >= 10 ? 3000 : 400) : 0, age }));
  it("doesn't make a star of three lucky jobs", () => {
    const odds = learn([...rows("Ana", 40, 28, 5), ...rows("Ben", 40, 16, 5), ...rows("New", 3, 3, 5)]);
    expect(odds("Ana", "Water heater", 5).rate).toBeGreaterThan(odds("Ben", "Water heater", 5).rate);
    expect(odds("New", "Water heater", 5).rate).toBeLessThan(0.75);
  });
  it("learns that old equipment sells for more", () => {
    const odds = learn([...rows("Ana", 30, 20, 5), ...rows("Ana", 30, 20, 14)]);
    expect(odds("Ana", "Water heater", 15).ticket).toBeGreaterThan(3 * odds("Ana", "Water heater", 3).ticket);
  });
  it("has nothing to say with no records", () => expect(learn([])("Ana", "Leak")).toEqual({ rate: 0, ticket: 0, jobs: 0 }));
});

const GOOD = `Agent: Thanks for calling, how can I help?
Caller: Hi, this is Maria Lopez. We have no hot water, the water heater is about 14 years old.
Agent: Sorry to hear that. How old is it, did you say 14? And what's the address with the ZIP code?
Caller: 12045 Oak Street, Folsom, 95630.
Agent: Best number to reach you?
Caller: 916-555-0142.
Agent: We can have someone there between 1 and 3 pm. Does that work?
Caller: Yes.
Agent: You're all set, the technician will text you on the way.`;

describe("hear", () => {
  it("turns a call into a booking", () => {
    const h = hear(GOOD);
    expect(h).toMatchObject({ customer: "Maria Lopez", phone: "(916) 555-0142", zip: "95630", kind: { type: "Water heater" }, age: 14, window: [780, 900], priority: "normal", danger: false });
    expect(h.checks.every((c) => c.ok)).toBe(true);
  });
  it("marks what the office forgot", () => {
    const h = hear("Office: Hello?\nCaller: My furnace is out and we have a newborn. I'm at 95814.\nOffice: OK, someone will look at it.");
    expect(h).toMatchObject({ kind: { type: "No heat" }, priority: "urgent", zip: "95814" });
    expect(h.checks.filter((c) => !c.ok).map((c) => c.id)).toEqual(["need", "address", "phone", "age", "offer", "close"]);
  });
  it("puts safety first when there is gas", () => {
    const h = hear("Agent: What's going on?\nCaller: I smell gas in the kitchen.\nAgent: What's the address?");
    expect(h).toMatchObject({ danger: true, priority: "urgent", kind: { type: "Gas leak" } });
    expect(h.checks.find((c) => c.id === "safety")?.ok).toBe(false);
  });
  it("copes with nothing", () => expect(hear("")).toMatchObject({ customer: "", zip: "", kind: undefined }));
  it.each([["it's 12 years old", 12], ["about 15 yrs", 15], ["installed in 2009", 17], ["no idea", undefined]])("age: %s", (text, age) => expect(ageIn(text, 2026)).toBe(age));
});

describe("check", () => {
  const day = sampleDay();
  const job = day.jobs.find((j) => j.type === "Tune-up")!;
  const said = (change: object, now = 450) => check(day, { ...job, ...change }, now).map((p) => p.text).join(" ");
  it("passes a good booking", () => expect(said({ age: 5 })).toBe(""));
  it("stops a job it can't place", () => {
    expect(said({ zip: "", place: undefined })).toMatch(/no ZIP code/);
    expect(said({ zip: "00000", place: undefined })).toMatch(/isn't a ZIP code/);
    expect(said({ skill: "roofing" })).toMatch(/Nobody here does roofing/);
  });
  it("notices when the notes and the booking disagree", () => {
    expect(said({ notes: "Water heater is leaking" })).toMatch(/which needs plumbing/);
    expect(said({ age: 3, notes: "Furnace, 14 years old" })).toMatch(/3 years old and the notes say 14/);
  });
  it("notices a window that has gone, and danger", () => {
    expect(said({}, 1100)).toMatch(/Call with a new time/);
    expect(said({ notes: "Furnace check-up, burning smell" })).toMatch(/dangerous/);
  });
  it("finds the two bad bookings in the sample day", () => {
    const found = day.jobs.flatMap((j) => check(day, j, 450));
    expect(found).toHaveLength(2);
  });
});
