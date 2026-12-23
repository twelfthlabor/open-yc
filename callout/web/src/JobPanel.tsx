import { useState } from "react";
import { check } from "../../src/core/check.ts";
import { assign, editJob, ownerOf, setStatus } from "../../src/core/day.ts";
import { candidates, schedule } from "../../src/core/plan.ts";
import { showTime } from "../../src/core/time.ts";
import type { Day, Job, Place } from "../../src/core/types.ts";
import { JobForm } from "./JobForm.tsx";
import { dollars, percent } from "./words.ts";

interface Props { job: Job; day: Day; now: number; zips: Map<string, Place>; change(d: Day): void; close(): void }

export function JobPanel({ job, day, now, zips, change, close }: Props) {
  const [editing, setEditing] = useState(false);
  const [copied, setCopied] = useState("");
  const owner = ownerOf(day, job.id);
  const tech = day.techs.find((t) => t.id === owner);
  const stop = tech && schedule(day, now).stops[tech.id].find((s) => s.job === job.id);
  const problems = check(day, job, now);
  const who = job.status === "open" ? candidates(day, job.id, now) : [];
  const from = day.shop ? ` from ${day.shop}` : "";
  const first = tech?.name.split(" ")[0];
  const messages: [string, string][] = !stop ? [] : job.status === "done"
    ? [["Ask for a review", `Thanks for having ${first}${from} out today. If you have a minute, a short review helps us a lot.`]]
    : [
      ["On the way", `${first}${from} is on the way and should be with you around ${showTime(stop.start)}.`],
      ["Running late", `${first}${from} is running behind and should be with you around ${showTime(stop.start)}. Does that still work for you?`],
    ];
  const copy = (name: string, text: string) => navigator.clipboard.writeText(text)
    .then(() => setCopied(`Copied "${name}".`), () => setCopied("This browser didn't allow copying. Select the text instead."));
  const where = !stop ? "Nobody is on it." : job.status === "done" ? `${tech.name} finished it.` : job.status === "working" ? `${tech.name} is there now.` : `${tech.name} gets there at ${showTime(stop.start)}.`;

  if (editing) {
    return (
      <>
        <h2>Change this job</h2>
        <JobForm day={day} zips={zips} from={job} act="Save changes" cancel={() => setEditing(false)} done={(j) => { change(editJob(day, job.id, j)); setEditing(false); }} />
      </>
    );
  }
  return (
    <div className="panel">
      <div className="top"><h2>{job.type}, {job.customer}</h2><button className="quiet" onClick={close}>Close</button></div>
      <p>{job.priority === "urgent" && <strong className="urgent">Urgent. </strong>}{showTime(job.from)} to {showTime(job.to)}, {job.minutes} min on site. {job.status === "canceled" ? "The customer canceled." : where}</p>
      {job.notes && <p className="notes">{job.notes}</p>}
      <p>ZIP {job.zip || "missing"}{job.phone && <>, <a href={`tel:${job.phone.replace(/[^\d+]/g, "")}`}>{job.phone}</a></>}{job.age !== undefined && `, equipment ${job.age} years old`}</p>
      {problems.length > 0 && <ul className="problems">{problems.map((p) => <li key={p.text} className={p.level}>{p.text}</li>)}</ul>}
      <div className="acts">
        {job.status === "open" && tech && !tech.out && <button onClick={() => change(setStatus(day, job.id, "working", now))}>Start</button>}
        {job.status === "working" && <button onClick={() => change(setStatus(day, job.id, "done", now))}>Finish</button>}
        {job.status === "working" && <button className="quiet" onClick={() => change(editJob(day, job.id, { minutes: job.minutes + 30 }))}>Needs 30 more min</button>}
        {job.status !== "open" && <button className="quiet" onClick={() => change(setStatus(day, job.id, "open", now))}>Back to not started</button>}
        {job.status === "open" && <button className="quiet" onClick={() => setEditing(true)}>Change details</button>}
        {job.status === "open" && <button className="quiet" onClick={() => change(setStatus(day, job.id, "canceled", now))}>Customer canceled</button>}
      </div>

      {who.length > 0 && (
        <>
          <h3>Who could go</h3>
          <table>
            <thead><tr><th scope="col">Technician</th><th scope="col">There at</th><th scope="col">Drive</th><th scope="col">Sells</th><th scope="col"><span className="hidden">Send</span></th></tr></thead>
            <tbody>
              {who.map((c) => {
                const t = day.techs.find((x) => x.id === c.tech)!;
                return (
                  <tr key={c.tech} className={c.no ? "no" : ""}>
                    <th scope="row">{t.name}</th>
                    {c.no ? <td colSpan={3}>{c.no[0].toUpperCase() + c.no.slice(1)}</td> : (
                      <>
                        <td>{showTime(c.start)}{c.late > 0 && <em>{Math.round(c.late)} min late</em>}</td>
                        <td>{Math.round(c.drive)} min</td>
                        <td>{c.odds.jobs ? <>{percent(c.odds.rate)}<small>at {dollars(c.odds.ticket)}</small></> : "No record"}</td>
                      </>
                    )}
                    <td>{c.tech === owner ? <span className="on">Going</span> : !t.out && <button className="quiet" aria-label={`Send ${t.name}`} onClick={() => change(assign(day, job.id, c.tech, now))}>{c.no ? "Send anyway" : "Send"}</button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {tech && (
            <div className="acts">
              <button className="quiet" onClick={() => change(editJob(day, job.id, { pinned: !job.pinned }))}>{job.pinned ? "Let the planner move it" : `Hold with ${first}`}</button>
              <button className="quiet" onClick={() => change(assign(day, job.id, null, now))}>Take off the board</button>
            </div>
          )}
        </>
      )}
      {messages.length > 0 && (
        <>
          <h3>Messages to send</h3>
          <ul className="messages">{messages.map(([name, text]) => <li key={name}><p>{text}</p><button className="quiet" aria-label={`Copy "${name}"`} onClick={() => copy(name, text)}>Copy</button></li>)}</ul>
          <p role="status" className="hint">{copied}</p>
        </>
      )}
    </div>
  );
}
