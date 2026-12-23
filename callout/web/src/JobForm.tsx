import { useState } from "react";
import { KINDS } from "../../src/core/intake.ts";
import { newId } from "../../src/core/load.ts";
import { readTime } from "../../src/core/time.ts";
import type { Day, Job, Place, Priority } from "../../src/core/types.ts";

interface Props { day: Day; zips: Map<string, Place>; from?: Partial<Job>; act: string; done(job: Job): void; cancel?(): void }

export function JobForm({ day, zips, from = {}, act, done, cancel }: Props) {
  const [error, setError] = useState("");
  const [type, setType] = useState(from.type ?? "");
  const kind = KINDS.find((k) => k.type.toLowerCase() === type.trim().toLowerCase());
  // What was booked stands until the kind of job is changed.
  const same = type === (from.type ?? "");
  const skills = [...new Set([...day.techs.flatMap((t) => t.skills), ...KINDS.map((k) => k.skill)])].sort();
  const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

  const submit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const text = (n: string) => String(f.get(n) ?? "").trim();
    const zip = text("zip");
    const [start, end] = [readTime(text("from")), readTime(text("to"))];
    const age = text("age");
    if (!text("customer") || !text("type") || !text("skill")) return setError("Fill in the customer, the kind of job and who it needs.");
    if (!zips.has(zip)) return setError(zips.size ? "That isn't a ZIP code on the Census list. Check it with the customer." : "The ZIP code list is still loading. Try again in a moment.");
    if (start === null || end === null || end < start) return setError("The window has to end after it starts.");
    done({
      id: newId(), status: "open", ...from,
      customer: text("customer"), phone: text("phone"), zip, place: zips.get(zip), type: text("type"), skill: text("skill").toLowerCase(), priority: text("priority") as Priority,
      from: start, to: end, minutes: Number(text("minutes")), age: age === "" ? undefined : Number(age), notes: text("notes"), knows: text("knows") || undefined,
    });
  };

  return (
    <form className="job-form" onSubmit={submit}>
      <label>Customer<input name="customer" required maxLength={80} defaultValue={from.customer} autoComplete="off" /></label>
      <label>Phone<input name="phone" type="tel" maxLength={30} defaultValue={from.phone} autoComplete="off" /></label>
      <label className="wide">Kind of job<input name="type" required maxLength={60} list="kinds" value={type} onChange={(e) => setType(e.target.value)} autoComplete="off" /></label>
      <label>Needs someone who does<input key={same ? "" : kind?.skill} name="skill" required maxLength={40} list="skills" defaultValue={same ? from.skill : kind?.skill ?? from.skill} autoComplete="off" /></label>
      <label>ZIP code<input name="zip" required inputMode="numeric" pattern="\d{5}" title="Five digits" maxLength={5} defaultValue={from.zip} autoComplete="off" /></label>
      <label>Window starts<input name="from" type="time" required defaultValue={clock(from.from ?? 480)} /></label>
      <label>Window ends<input name="to" type="time" required defaultValue={clock(from.to ?? 720)} /></label>
      <label>Minutes on site<input key={same ? "" : kind?.type} name="minutes" type="number" required min={5} max={720} defaultValue={(same ? from.minutes : kind?.minutes) ?? 90} /></label>
      <label>Equipment age, years<input name="age" type="number" min={0} max={99} defaultValue={from.age} /></label>
      <label>How soon<select name="priority" defaultValue={from.priority ?? "normal"}><option value="urgent">Urgent</option><option value="normal">In the window</option><option value="flexible">Can wait</option></select></label>
      <label>Customer knows<select name="knows" defaultValue={from.knows ?? ""}><option value="">Nobody</option>{day.techs.map((t) => <option key={t.id}>{t.name}</option>)}</select></label>
      <label className="wide">Notes<textarea name="notes" rows={3} maxLength={2000} defaultValue={from.notes} /></label>
      <datalist id="kinds">{KINDS.map((k) => <option key={k.type} value={k.type} />)}</datalist>
      <datalist id="skills">{skills.map((s) => <option key={s} value={s} />)}</datalist>
      {error && <p className="trouble wide" role="alert">{error}</p>}
      <div className="acts wide"><button className="main">{act}</button>{cancel && <button type="button" className="quiet" onClick={cancel}>Cancel</button>}</div>
    </form>
  );
}
