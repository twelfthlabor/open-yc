import { useState } from "react";
import { accept, decline } from "../../src/core/day.ts";
import type { Suggestion } from "../../src/core/plan.ts";
import type { Day } from "../../src/core/types.ts";
import { count, dollars, hours } from "./words.ts";

const key = (s: Suggestion) => JSON.stringify(s.routes);

function effects({ before, after }: Suggestion): string {
  const said: string[] = [];
  const say = (n: number, more: string, less: string, show: (n: number) => string = hours) => { if (Math.abs(n) >= 1) said.push(`${show(Math.abs(n))} ${n > 0 ? more : less}`); };
  say(after.placed - before.placed, "more on the board", "off the board", (n) => count(n, "job"));
  say(after.sales - before.sales, "more in likely sales", "less in likely sales", dollars);
  say(after.drive - before.drive, "more driving", "less driving");
  say(after.late - before.late, "more lateness", "less lateness");
  say(after.overtime - before.overtime, "more overtime", "less overtime");
  return said.join(", ");
}

interface Props { day: Day; list: Suggestion[] | null; change(d: Day): void; choose(id: string): void; openShop(): void }

export function Suggestions({ day, list, change, choose, openShop }: Props) {
  const [refused, setRefused] = useState<string[]>([]);
  const jobs = new Map(day.jobs.map((j) => [j.id, j]));
  const names = new Map(day.techs.map((t) => [t.id, t.name]));
  const shown = list?.filter((s) => !refused.includes(key(s)));
  const held = new Set(Object.values(day.routes).flat());
  const waiting = day.jobs.filter((j) => j.status === "open" && !held.has(j.id)).length;
  const fresh = !Object.values(day.routes).some((r) => r.length);

  const title = (s: Suggestion) => {
    const first = (id: string) => names.get(id)!.split(" ")[0];
    const who = Object.keys(s.routes).map(first);
    const people = who.length > 1 ? `${who.slice(0, -1).join(", ")} and ${who.at(-1)}` : who[0];
    if (!s.moves.length) return `Change the order of ${people}'s jobs`;
    if (s.moves.length === 1) {
      const [m] = s.moves;
      const { customer } = jobs.get(m.job)!;
      return m.to ? `Send ${first(m.to)} to ${customer}` : `Call ${customer} with a new time`;
    }
    return who.length === 1 ? `Give ${people} ${count(s.moves.length, "job")}` : `Move ${count(s.moves.length, "job")} between ${people}`;
  };

  return (
    <div>
      <h2>{fresh ? "Plan for today" : "Suggested changes"}</h2>
      {day.sample && fresh && <p className="hint">This is a made-up shop to try things on. Bring in your own under Shop.</p>}
      <p role="status" className="hidden">{shown ? count(shown.length, "suggestion") : ""}</p>
      {!shown ? <p className="hint">Working it out.</p>
        : !day.techs.length || !day.jobs.length ? <p>Load your technicians and today's jobs, and a plan shows up here. <button className="link" onClick={openShop}>Open Shop</button></p>
        : !shown.length && waiting ? <p>Nobody can take the {count(waiting, "job")} that {waiting === 1 ? "is" : "are"} waiting. Open one to see why. If this is for another day, set the time to when that day starts.</p>
        : !shown.length ? <p>Nothing worth changing right now. When a job runs over, someone goes home or a new call comes in, the fix shows up here.</p>
        : (
          <>
            <button className="main" onClick={() => change(shown.reduce(accept, day))}>{fresh ? "Use this plan" : shown.length === 1 ? "Make this change" : `Make all ${shown.length} changes`}</button>
            <ul className="suggestions">
              {shown.map((s) => (
                <li key={key(s)}>
                  <h3>{title(s)}</h3>
                  <p className="effects">{effects(s)}</p>
                  <ul>
                    {s.moves.map((m) => {
                      const j = jobs.get(m.job)!;
                      return (
                        <li key={m.job}>
                          <button className="link" onClick={() => choose(m.job)}>{j.type}, {j.customer}</button>
                          {m.from && m.to && <span> from {names.get(m.from)} to {names.get(m.to)}</span>}
                          <p>{m.why}.</p>
                        </li>
                      );
                    })}
                  </ul>
                  <div className="acts">
                    {(fresh || shown.length > 1) && <button onClick={() => change(accept(day, s))}>{fresh ? "Use this part" : "Make this change"}</button>}
                    <button className="quiet" onClick={() => { setRefused([...refused, key(s)]); change(decline(day, s)); }}>Leave it as it is</button>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
    </div>
  );
}
