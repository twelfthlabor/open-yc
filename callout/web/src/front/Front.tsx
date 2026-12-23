import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { accept, assign } from "../../../src/core/day.ts";
import { candidates, money, schedule, type Move, type Suggestion } from "../../../src/core/plan.ts";
import { sampleDay } from "../../../src/core/sample.ts";
import { showTime } from "../../../src/core/time.ts";
import type { Day } from "../../../src/core/types.ts";
import { Board } from "../Board.tsx";
import { count, hours, percent } from "../words.ts";
import { RoadMap } from "./RoadMap.tsx";
import { catchUp, stopsOf, where, type Run } from "./run.ts";

const SOURCE = "https://github.com/twelfthlabor/open-yc/tree/main/callout";
const OPENS = 450;
const CLOSES = 1200;
const PACE = 9; // minutes of the day in a second
const FIRST = "t3"; // Carla, whose day is the fullest

const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const first = (name: string) => name.split(" ")[0];

/** The planner takes a moment, so it runs beside the page. */
const plan = (day: Day, now: number) => new Promise<Suggestion[]>((done, fail) => {
  const planner = new Worker(new URL("../planner.ts", import.meta.url), { type: "module" });
  planner.onmessage = (e: MessageEvent<Suggestion[]>) => { planner.terminate(); done(e.data); };
  planner.onerror = () => { planner.terminate(); fail(new Error("The planner stopped")); };
  planner.postMessage({ day, now });
});

const Mark = () => <svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="6" /><path d="M4 16h24" /></svg>;

export function Front() {
  const [run, setRun] = useState<Run>(() => ({ day: sampleDay(), since: OPENS, drives: {} }));
  const [t, setT] = useState(OPENS);
  const [ready, setReady] = useState(false);
  const [going, setGoing] = useState(() => !calm());
  const [news, setNews] = useState<{ who: string; at: number; moves: Move[] } | null>(null);
  const [shown, setShown] = useState<string[]>([]);
  const [look, setLook] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>("j13");
  const [trouble, setTrouble] = useState("");

  const settle = useCallback((next: Run, then?: (all: Suggestion[]) => void) => {
    setReady(false);
    plan(next.day, next.since).then((all) => {
      setRun({ ...next, day: all.reduce(accept, next.day) });
      setT(next.since);
      setReady(true);
      then?.(all);
    }).catch(() => setTrouble("The planner stopped. Reload the page to start it again."));
  }, []);
  const morning = useCallback(() => {
    setNews(null);
    setShown([]);
    settle({ day: sampleDay(), since: OPENS, drives: {} }, () => { if (calm()) setT(600); });
  }, [settle]);
  useEffect(morning, [morning]);

  const last = useRef(0);
  useEffect(() => {
    if (!ready || !going) return;
    let frame = 0;
    last.current = 0;
    const tick = (ms: number) => {
      // A tab that was hidden carries on where it left off.
      const passed = last.current ? Math.min(100, ms - last.current) : 0;
      last.current = ms;
      setT((was) => Math.min(CLOSES, was + (passed / 1000) * PACE));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [ready, going]);

  const { day } = run;
  const stops = useMemo(() => stopsOf(run), [run]);
  const over = t >= CLOSES;
  const leave = (id: string) => {
    if (!ready || over) return;
    const who = day.techs.find((x) => x.id === id)!;
    settle(catchUp(run, t, id), (all) => {
      const moves = all.flatMap((s) => s.moves);
      setNews({ who: first(who.name), at: t, moves });
      setShown([...new Set(moves.flatMap((m) => m.to ?? []))]);
    });
  };
  const minute = Math.floor(t / 5) * 5;
  const now = useMemo(() => catchUp(run, minute), [run, minute]);
  const change = (next: Day) => {
    const gone = next.techs.find((x, i) => x.out && !day.techs[i].out);
    if (gone) leave(gone.id);
    else if (ready) settle({ ...now, day: { ...now.day, techs: next.techs } });
  };

  const name = (id: string | null) => first(day.techs.find((x) => x.id === id)?.name ?? "");
  const job = (id: string) => day.jobs.find((j) => j.id === id)!;
  const moved = news?.moves.filter((m) => m.to) ?? [];
  const dropped = news?.moves.filter((m) => !m.to) ?? [];
  const carla = day.techs.find((x) => x.id === FIRST)!;
  const { totals } = useMemo(() => schedule(day, run.since), [day, run.since]);

  return (
    <>
      <main className="front">
        <section className="hero">
          <div className="masthead">
            <a className="brand" href="./"><Mark />callout</a>
            <a href={SOURCE}>Source</a>
          </div>
          <div className="pitch">
            <h1>Someone goes home sick. The day gets a new plan.</h1>
            <p>callout is dispatch for plumbing, heating and electrical shops. It picks who goes to which job, says why, and works it out again when the day changes.</p>
            <div className="acts">
              {news || over || carla.out
                ? <button disabled={!ready} onClick={morning}>Start the day again</button>
                : <button disabled={!ready} onClick={() => leave(FIRST)}>Send Carla home sick</button>}
              <a className="board-link" href="./board">Open the board</a>
            </div>
            <div className="news" aria-live="polite">
              {trouble ? <p>{trouble}</p> : news ? (
                <>
                  <h2>{news.who} left at {showTime(Math.round(news.at))}. {news.moves.length
                    ? `${count(moved.length, "job")} ${moved.length === 1 ? "has" : "have"} someone new${dropped.length ? `, ${dropped.length} to call back` : ""}.` : "No job had to move."}</h2>
                  <ul>
                    {[...dropped, ...moved].slice(0, 2).map((m) => (
                      <li key={m.job}><b>{job(m.job).type} for {job(m.job).customer}{m.to ? ` to ${name(m.to)}` : ""}</b>{m.why}</li>
                    ))}
                  </ul>
                </>
              ) : <p>This is a made-up shop with 8 technicians and 24 jobs. Send anyone home and the planner runs here, in this tab.</p>}
            </div>
          </div>
          <div className="town">
            <RoadMap day={day} stops={stops} t={t} shown={look ? [look] : shown} />
            <div className="clock">
              <time>{showTime(Math.floor(t))}</time>
              <button className="quiet" disabled={over || !ready} onClick={() => setGoing(!going)}>{going ? "Pause" : "Play"}</button>
            </div>
          </div>
          <ul className="vans" aria-label="Technicians">
            {day.techs.map((tech) => {
              const here = where(day, stops, tech.id, t);
              const what = here.stop && job(here.stop.job);
              return (
                <li key={tech.id} className={here.doing} onPointerEnter={() => setLook(tech.id)} onPointerLeave={() => setLook(null)}>
                  <b>{tech.name}</b>
                  <span>{here.doing === "off" ? "Gone home" : here.doing === "finished" ? (stops[tech.id].length ? "Done for the day" : "Nothing booked yet") : here.doing === "waiting" ? `Next: ${what!.type.toLowerCase()} at ${showTime(Math.round(here.stop!.start))}`
                    : here.doing === "driving" ? `Driving to ${what!.customer}` : `${what!.type} for ${what!.customer}`}</span>
                  {!tech.out && <button className="link" disabled={!ready || over} aria-label={`Send ${tech.name} home`} onClick={() => leave(tech.id)} onFocus={() => setLook(tech.id)} onBlur={() => setLook(null)}>Send home</button>}
                </li>
              );
            })}
          </ul>
        </section>

        <section className="same">
          <div className="lead">
            <h2>The same day, on the board</h2>
            <p>Pick a job to see everyone who could take it, and what sending them would mean. Drag a job to someone else and it stays there, whatever the planner thinks.</p>
          </div>
          <div className="pair">
            <div className="left">
              <Board day={now.day} now={minute} stops={stops} chosen={chosen} choose={setChosen} change={change}
                send={(id, tech) => { if (ready) settle({ ...now, day: assign(now.day, id, tech, minute) }); }} />
            </div>
            {chosen && <Who day={now.day} id={chosen} now={minute} />}
          </div>
          <p className="sum">{totals.placed} of {day.jobs.length} jobs covered, {hours(totals.drive)} of driving still planned, {totals.late ? `${hours(totals.late)} late in all` : "nobody late"}.</p>
        </section>

        <section className="proof">
          <h2>It weighs every job in dollars</h2>
          <div className="columns">
            <p>Likely sales come from the shop's own finished jobs: how often each person sells that kind of work, and for how much. Driving, lateness and overtime cost what you say they cost. Moving a customer who already has someone costs a little too, so the board doesn't churn.</p>
            <p>On 40 made-up days it sold 4% more and ran 29% less late than sending the closest person to the most urgent job. On 56 published routing problems it used 5.7% more vehicles than the best known answers. A real shop hasn't tried it yet, and drive times are estimates without traffic.</p>
          </div>
          <div className="yours">
            <h2>Try it on your shop</h2>
            <p>Load your technicians, jobs and finished work from three spreadsheets. There is no account and no model, and nothing you load leaves your browser.</p>
            <a className="board-link" href="./board">Open the board</a>
          </div>
        </section>
      </main>
      <footer className="end">
        <p>Open source under the MIT license. Modeled on <a href="https://www.ycombinator.com/companies/fleety">Fleety</a> and not affiliated with it. The roads on the map are drawn, not surveyed.</p>
        <a href={SOURCE}>Source on GitHub</a>
      </footer>
    </>
  );
}

function Who({ day, id, now }: { day: Day; id: string; now: number }) {
  const job = day.jobs.find((j) => j.id === id)!;
  const list = useMemo(() => candidates(day, id, now), [day, id, now]);
  const holder = Object.keys(day.routes).find((t) => day.routes[t].includes(id));
  const settled = job.status !== "open";
  return (
    <aside aria-label="Who could take this job">
      <h3>{job.type} for {job.customer}</h3>
      <p>{job.notes} Promised {showTime(job.from)} to {showTime(job.to)}.</p>
      {settled ? <p className="hint">{job.status === "done" ? "This one is finished." : "Someone is already on it."} It stays where it is.</p> : (
        <table>
          <thead><tr><th scope="col">Who</th><th scope="col">Drive</th><th scope="col">Usually sells</th></tr></thead>
          <tbody>
            {list.filter((c) => !c.no).map((c) => {
              const tech = day.techs.find((t) => t.id === c.tech)!;
              return (
                <tr key={c.tech} className={c.tech === holder ? "on" : ""}>
                  <th scope="row">{tech.name}{c.tech === holder ? ", going" : ""}</th>
                  <td>{Math.round(c.drive)} min{c.late > 0 && <em>{Math.round(c.late)} min late</em>}</td>
                  <td>{percent(c.odds.rate)} at {money(c.odds.ticket)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {!settled && <p className="hint">{count(list.filter((c) => c.no).length, "other")} can't go, because of training, hours or a full day.</p>}
    </aside>
  );
}
