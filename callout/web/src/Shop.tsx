import { useState } from "react";
import { readDay } from "../../src/core/day.ts";
import { newId, readHistory, readJobs, readTechs, writePlan, type Loaded } from "../../src/core/load.ts";
import { sampleDay } from "../../src/core/sample.ts";
import { readTime, showTime } from "../../src/core/time.ts";
import type { Day, Place, Rates } from "../../src/core/types.ts";
import { count, save } from "./words.ts";

const EXAMPLES = {
  technicians: "Technician,Skills,ZIP,Start,End\r\nAna Whitlock,plumbing; drains,95814,8:00 AM,5:00 PM\r\n",
  jobs: "Customer,Phone,ZIP,Job type,Skill,Window,Minutes,Priority,Equipment age,Notes,Technician\r\nMaria Lopez,(916) 555-0142,95630,Water heater,plumbing,1pm-3pm,120,normal,14,No hot water,\r\n",
  "finished-jobs": "Technician,Job type,Sold,Amount,Equipment age\r\nAna Whitlock,Water heater,yes,2400,14\r\n",
};
const RATE_NAMES: [keyof Rates, string, number, number][] = [
  ["driveHour", "An hour of driving costs, $", 0, 1000], ["lateHour", "An hour late costs, $", 0, 5000],
  ["overtimeHour", "An hour of overtime costs, $", 0, 1000], ["milesPerHour", "Usual driving speed, mph", 5, 80],
];

export function Shop({ day, now, zips, change, empty }: { day: Day; now: number; zips: Map<string, Place>; change(d: Day): void; empty(): Day }) {
  const [report, setReport] = useState<{ about: string; problems: string[] } | null>(null);
  const [error, setError] = useState("");

  // Made-up sales records must never be mixed into a real shop's numbers.
  const mine = day.sample ? empty() : day;
  const load = <T,>(what: keyof typeof EXAMPLES, read: (text: string) => Loaded<T>, use: (rows: T[]) => Day, note: string) => (
    <li>
      <label className="file">Load {what.replace("-", " ")}
        <input type="file" accept=".csv,.tsv,.txt,text/csv" disabled={!zips.size} onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          const { rows, problems } = read(await file.text());
          setReport({ about: `${file.name}: ${count(rows.length, "row")} loaded${problems.length ? `, ${problems.length} left out` : ""}.`, problems });
          if (rows.length) change(use(rows));
        }} />
      </label>
      <p>{note} <button className="link" onClick={() => save(`${what}.csv`, EXAMPLES[what], "text/csv")}>Get an example<span className="hidden"> file for {what.replace("-", " ")}</span></button></p>
    </li>
  );
  const addTech = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const zip = String(f.get("zip"));
    const skills = String(f.get("skills")).toLowerCase().split(/[,;]/).map((s) => s.trim()).filter(Boolean);
    const [start, end] = [readTime(String(f.get("start"))), readTime(String(f.get("end")))];
    if (!zips.has(zip)) return setError("That isn't a ZIP code on the Census list.");
    if (!skills.length) return setError("Say what they do, such as plumbing.");
    if (start === null || end === null || end <= start) return setError("The shift has to end after it starts.");
    setError("");
    change({ ...day, techs: [...day.techs, { id: newId(), name: String(f.get("name")).trim(), skills, zip, home: zips.get(zip)!, start, end }] });
    e.currentTarget.reset();
  };

  return (
    <main className="two">
      <section>
        <h2>Bring in your day</h2>
        <p>Export these from the system you use now, as CSV. Common column names are understood, and rows that can't be read are listed so nothing goes missing quietly.</p>
        <ul className="files">
          {load("technicians", (t) => readTechs(t, zips), (techs) => ({ ...mine, techs, routes: {}, jobs: mine.jobs.map((j) => ({ ...j, pinned: false, status: j.status === "canceled" ? j.status : "open" })) }), "Name, skills, home ZIP code and hours. Replaces who is here now and clears the board.")}
          {load("jobs", (t) => readJobs(t, zips), (jobs) => ({ ...mine, jobs, routes: {} }), "Customer, ZIP code, kind of job and arrival window. Replaces today's jobs.")}
          {load("finished-jobs", readHistory, (history) => ({ ...mine, history }), `Who did what, and what it sold for. This is how it learns who sells what. ${count(day.history.length, "finished job")} loaded.`)}
        </ul>
        {!zips.size && <p className="hint">Loading the ZIP code list.</p>}
        {report && <div role="status" className="report"><p>{report.about}</p>{report.problems.length > 0 && <ul>{report.problems.slice(0, 20).map((p) => <li key={p}>{p}</li>)}{report.problems.length > 20 && <li>And {report.problems.length - 20} more.</li>}</ul>}</div>}

        <h2>Take it with you</h2>
        <div className="acts">
          <button onClick={() => save("plan.csv", writePlan(day, now), "text/csv")}>Save the plan as CSV</button>
          <button className="quiet" onClick={() => save("callout-day.json", JSON.stringify(day), "application/json")}>Save the whole day</button>
          <label className="file quiet">Open a saved day<input type="file" accept=".json" onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            const opened = readDay(await file.text());
            setReport({ about: opened ? `${file.name} is open.` : `${file.name} isn't a day saved from callout.`, problems: [] });
            if (opened) change(opened);
          }} /></label>
        </div>
        <h2>Start over</h2>
        <p>Undo on the board brings back what was there.</p>
        <div className="acts"><button className="quiet" onClick={() => change(empty())}>Start with nothing</button><button className="quiet" onClick={() => change(sampleDay())}>Open the sample shop</button></div>
      </section>
      <section>
        <h2>The shop</h2>
        <form className="job-form" onSubmit={(e) => e.preventDefault()}>
          <label className="wide">Name, as customers see it<input maxLength={60} defaultValue={day.shop} key={day.shop} onBlur={(e) => { if (e.target.value !== day.shop) change({ ...day, shop: e.target.value }); }} /></label>
          {RATE_NAMES.map(([k, label, min, max]) => (
            <label key={k}>{label}<input type="number" min={min} max={max} defaultValue={day.rates[k]} key={day.rates[k]} onBlur={(e) => { const n = e.target.valueAsNumber; if (n >= min && n <= max) change({ ...day, rates: { ...day.rates, [k]: n } }); else e.target.value = String(day.rates[k]); }} /></label>
          ))}
        </form>
        <p className="hint">The planner weighs these against likely sales. Raise the cost of an hour late and it keeps more windows; lower it and it chases bigger jobs.</p>

        <h2>Technicians</h2>
        {day.techs.length > 0 && (
          <ul className="crew">
            {day.techs.map((t) => (
              <li key={t.id}>
                <div><b>{t.name}</b><p>{t.skills.join(", ")}. {showTime(t.start)} to {showTime(t.end)}, from {t.zip}.</p></div>
                <button className="quiet" aria-label={`Remove ${t.name}`} onClick={() => {
                  const { [t.id]: _, ...routes } = day.routes;
                  const held = new Set(day.routes[t.id]);
                  change({ ...day, techs: day.techs.filter((x) => x.id !== t.id), routes, jobs: day.jobs.map((j) => (held.has(j.id) ? { ...j, pinned: false, status: "open", began: undefined, ended: undefined } : j)) });
                }}>Remove</button>
              </li>
            ))}
          </ul>
        )}
        <h3>Add a technician</h3>
        <form className="job-form" onSubmit={addTech}>
          <label>Name<input name="name" required maxLength={60} autoComplete="off" /></label>
          <label>Home ZIP code<input name="zip" required pattern="\d{5}" title="Five digits" maxLength={5} inputMode="numeric" autoComplete="off" /></label>
          <label className="wide">What they do, separated by commas<input name="skills" required maxLength={120} placeholder="plumbing, drains" autoComplete="off" /></label>
          <label>Starts<input name="start" type="time" required defaultValue="08:00" /></label>
          <label>Ends<input name="end" type="time" required defaultValue="17:00" /></label>
          {error && <p className="trouble wide" role="alert">{error}</p>}
          <div className="acts wide"><button>Add technician</button></div>
        </form>
      </section>
    </main>
  );
}
