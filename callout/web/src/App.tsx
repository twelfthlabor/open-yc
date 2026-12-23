import { useEffect, useMemo, useState } from "react";
import { addJob, assign, emptyDay, readDay } from "../../src/core/day.ts";
import { readZips } from "../../src/core/drive.ts";
import { clock, schedule, type Suggestion } from "../../src/core/plan.ts";
import { sampleDay } from "../../src/core/sample.ts";
import type { Day, Place } from "../../src/core/types.ts";
import { Board } from "./Board.tsx";
import { Calls } from "./Calls.tsx";
import { JobForm } from "./JobForm.tsx";
import { JobPanel } from "./JobPanel.tsx";
import { Shop } from "./Shop.tsx";
import { Suggestions } from "./Suggestions.tsx";
import { dollars, hours } from "./words.ts";

const SAVED = "callout-day";
const PAGES = ["Board", "Calls", "Shop"] as const;

const saved = (): Day => {
  try { return readDay(localStorage.getItem(SAVED) ?? "") ?? sampleDay(); } catch { return sampleDay(); }
};
const timeValue = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export function App() {
  const [day, setDay] = useState(saved);
  const [past, setPast] = useState<Day[]>([]);
  const [page, setPage] = useState<(typeof PAGES)[number]>("Board");
  const [chosen, setChosen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [zips, setZips] = useState(() => new Map<string, Place>());
  const [trouble, setTrouble] = useState("");
  const [found, setFound] = useState<{ day: Day; list: Suggestion[] } | null>(null);
  const [now, setNow] = useState(() => clock(day));

  useEffect(() => {
    fetch("./zips.txt").then((r) => { if (!r.ok) throw new Error(); return r.text(); }).then((t) => setZips(readZips(t)))
      .catch(() => setTrouble("The ZIP code list didn't load, so new jobs can't be placed. Reload the page to try again."));
  }, []);
  useEffect(() => {
    setNow(clock(day));
    if (day.now !== "clock") return;
    const timer = setInterval(() => setNow(clock(day)), 10_000);
    return () => clearInterval(timer);
  }, [day]);
  useEffect(() => {
    try { localStorage.setItem(SAVED, JSON.stringify(day)); } catch { setTrouble("This browser won't keep the day. Save it to a file under Shop before you close the page."); }
  }, [day]);
  useEffect(() => {
    const planner = new Worker(new URL("./planner.ts", import.meta.url), { type: "module" });
    planner.onmessage = (e: MessageEvent<Suggestion[]>) => setFound({ day, list: e.data });
    planner.onerror = () => setTrouble("The planner stopped. The board still works by hand; reload the page to get suggestions back.");
    planner.postMessage({ day, now });
    return () => planner.terminate();
  }, [day, now]);

  const change = (next: Day) => { if (next !== day) { setPast([...past.slice(-49), day]); setDay(next); } };
  const undo = () => { setDay(past.at(-1)!); setPast(past.slice(0, -1)); };
  const { stops, totals } = useMemo(() => schedule(day, now), [day, now]);
  const live = day.jobs.filter((j) => j.status !== "canceled").length;
  const job = day.jobs.find((j) => j.id === chosen);

  return (
    <>
      <header>
        <h1><svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="6" /><path d="M4 16h24" /></svg>callout</h1>
        <nav aria-label="Pages">
          {PAGES.map((p) => <button key={p} aria-current={p === page ? "page" : undefined} onClick={() => setPage(p)}>{p}</button>)}
        </nav>
        <p className="shop">{day.shop || "Your shop"}</p>
        <div className="time">
          <label>Time now <input type="time" value={timeValue(now)} onChange={(e) => {
            const [h, m] = e.target.value.split(":").map(Number);
            if (Number.isFinite(h + m)) setDay({ ...day, now: h * 60 + m });
          }} /></label>
          <button className="quiet" disabled={day.now === "clock"} onClick={() => setDay({ ...day, now: "clock" })}>Use the clock</button>
        </div>
      </header>
      {trouble && <p className="trouble" role="alert">{trouble}</p>}

      {page === "Board" && (
        <main className="board-page">
          <section className="left" aria-label="Dispatch board">
            <div className="bar">
              <dl>
                <div><dt>On the board</dt><dd>{totals.placed} of {live} jobs</dd></div>
                <div><dt>Likely sales</dt><dd>{day.history.length ? dollars(totals.sales) : "No records yet"}</dd></div>
                <div><dt>Driving</dt><dd>{hours(totals.drive)}</dd></div>
                <div className={totals.late ? "bad" : ""}><dt>Late</dt><dd>{totals.late ? hours(totals.late) : "None"}</dd></div>
              </dl>
              <div className="acts">
                <button className="quiet" disabled={!past.length} onClick={undo}>Undo</button>
                <button onClick={() => { setAdding(true); setChosen(null); }}>Add a job</button>
              </div>
            </div>
            <Board day={day} now={now} stops={stops} chosen={chosen} change={change}
              choose={(id) => { setAdding(false); setChosen(id === chosen ? null : id); }}
              send={(id, tech) => change(assign(day, id, tech, now))} />
          </section>
          <aside aria-label={adding ? "Add a job" : job ? "Job" : "Suggestions"}>
            {adding ? (
              <>
                <h2>Add a job</h2>
                <JobForm day={day} zips={zips} act="Add to the board" cancel={() => setAdding(false)}
                  done={(j) => { change(addJob(day, j)); setAdding(false); }} />
              </>
            ) : job ? (
              <JobPanel key={job.id} job={job} day={day} now={now} zips={zips} change={change} close={() => setChosen(null)} />
            ) : (
              <Suggestions day={day} list={found?.day === day ? found.list : null} change={change} choose={setChosen} openShop={() => setPage("Shop")} />
            )}
          </aside>
        </main>
      )}
      {page === "Calls" && <Calls day={day} zips={zips} add={(j) => { change(addJob(day, j)); setChosen(j.id); setAdding(false); setPage("Board"); }} />}
      {page === "Shop" && <Shop day={day} now={now} zips={zips} change={(d) => { change(d); setChosen(null); }} empty={emptyDay} />}
      <footer>Everything stays in this browser. Drive times are estimates from ZIP code centres, without traffic.</footer>
    </>
  );
}
