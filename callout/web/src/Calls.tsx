import { useMemo, useState } from "react";
import { hear } from "../../src/core/intake.ts";
import type { Day, Job, Place } from "../../src/core/types.ts";
import { JobForm } from "./JobForm.tsx";

const SAMPLE = `Agent: Thanks for calling, how can I help?
Caller: Hi, this is Maria Lopez. We have no hot water. The water heater is about 14 years old and there's rust around the bottom.
Agent: Sorry to hear that. What's the address, with the ZIP code?
Caller: 212 Oak Street in Folsom, 95630.
Agent: We can have someone there between 1 and 3 pm. Does that work?
Caller: Yes, that's fine.
Agent: You're all set, the technician will text you on the way.`;

export function Calls({ day, zips, add }: { day: Day; zips: Map<string, Place>; add(j: Job): void }) {
  const [text, setText] = useState("");
  const heard = useMemo(() => (text.trim() ? hear(text) : null), [text]);
  const missed = heard?.checks.filter((c) => !c.ok) ?? [];
  const from: Partial<Job> | undefined = heard ? {
    customer: heard.customer, phone: heard.phone, zip: heard.zip, type: heard.kind?.type, skill: heard.kind?.skill, minutes: heard.kind?.minutes,
    priority: heard.priority, age: heard.age, notes: heard.notes, ...(heard.window && { from: heard.window[0], to: heard.window[1] }),
  } : undefined;
  return (
    <main className="two">
      <section>
        <h2>Paste a call</h2>
        <p>Put in the transcript from your phone system, one line per speaker. It becomes a booking, with a note of anything the office forgot to ask.</p>
        <label className="hidden" htmlFor="call">Call transcript</label>
        <textarea id="call" rows={16} maxLength={50_000} value={text} onChange={(e) => setText(e.target.value)} placeholder={"Agent: Thanks for calling, how can I help?\nCaller: ..."} />
        <div className="acts"><button className="quiet" onClick={() => setText(SAMPLE)}>Try a sample call</button>{text && <button className="quiet" onClick={() => setText("")}>Clear</button>}</div>
      </section>
      {heard && (
        <section aria-live="polite">
          {heard.danger && <p className="trouble" role="alert">This caller may be in danger. They should be out of the house and on the phone with 911 or the gas company before anything is booked.</p>}
          <h2>{missed.length ? `${heard.checks.length - missed.length} of ${heard.checks.length} things covered on the call` : "Everything was covered on the call"}</h2>
          <ul className="checks">
            {heard.checks.map((c) => (
              <li key={c.id} className={c.ok ? "ok" : "missed"}>
                <svg viewBox="0 0 16 16" aria-hidden="true">{c.ok ? <path d="m3 8.5 3.2 3.2L13 5" /> : <path d="m4 4 8 8M12 4l-8 8" />}</svg>
                <div><b>{c.ok ? c.label : `Missed: ${c.label[0].toLowerCase()}${c.label.slice(1)}`}</b>{!c.ok && <p>Next time: “{c.say}”</p>}</div>
              </li>
            ))}
          </ul>
          <h2>The booking</h2>
          <JobForm key={text} day={day} zips={zips} from={from} act="Add to the board" done={add} />
        </section>
      )}
    </main>
  );
}
