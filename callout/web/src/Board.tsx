import { useState } from "react";
import { check } from "../../src/core/check.ts";
import { editTech } from "../../src/core/day.ts";
import type { Stop } from "../../src/core/plan.ts";
import { showTime } from "../../src/core/time.ts";
import type { Day, Job } from "../../src/core/types.ts";
import { count, tradeClass } from "./words.ts";

interface Props {
  day: Day;
  now: number;
  stops: Record<string, Stop[]>;
  chosen: string | null;
  choose(id: string): void;
  change(day: Day): void;
  send(job: string, tech: string | null): void;
}

export function Board({ day, now, stops, chosen, choose, change, send }: Props) {
  const [over, setOver] = useState<string | null>(null);
  const jobs = new Map(day.jobs.map((j) => [j.id, j]));
  const all = Object.values(stops).flat();
  const placed = new Set(all.map((s) => s.job));
  const waiting = day.jobs.filter((j) => j.status !== "canceled" && !placed.has(j.id));

  const lo = Math.floor(Math.min(480, ...day.techs.map((t) => t.start), ...all.map((s) => s.start)) / 60) * 60;
  const hi = Math.ceil(Math.max(1020, ...day.techs.map((t) => t.end), ...all.map((s) => s.end)) / 60) * 60;
  const x = (m: number) => `${(100 * (Math.min(hi, Math.max(lo, m)) - lo)) / (hi - lo)}%`;
  const w = (m: number) => `${(100 * m) / (hi - lo)}%`;
  const marks = Array.from({ length: (hi - lo) / 60 }, (_, i) => lo + i * 60);

  const target = (tech: string | null) => ({
    onDragOver: (e: React.DragEvent) => { if (e.dataTransfer.types.includes("text/callout")) { e.preventDefault(); setOver(tech ?? "tray"); } },
    onDragLeave: () => setOver(null),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setOver(null);
      const job = jobs.get(e.dataTransfer.getData("text/callout"));
      if (job?.status === "open" && job.place) send(job.id, tech);
    },
  });
  const card = (job: Job, stop?: Stop) => {
    const wrong = check(day, job, now).length > 0;
    const said = [
      stop && `${showTime(stop.start)} to ${showTime(stop.end)}`, job.type, job.customer,
      job.priority === "urgent" && "urgent", stop?.late ? `${Math.round(stop.late)} minutes late` : "",
      job.status === "done" ? "done" : job.status === "working" ? "under way" : "", job.pinned && "held here", wrong && "needs a look",
    ].filter(Boolean).join(", ");
    return {
      className: `job ${tradeClass(job.skill)} ${job.status} ${stop?.late ? "late" : ""}`,
      "aria-label": said, "aria-pressed": job.id === chosen, title: said, onClick: () => choose(job.id),
      draggable: job.status === "open" && !!job.place,
      onDragStart: (e: React.DragEvent) => { e.dataTransfer.setData("text/callout", job.id); e.dataTransfer.effectAllowed = "move"; },
      children: (
        <>
          <b>{job.priority === "urgent" && <i className="flag">Urgent</i>}{job.type}</b>
          <span>{stop?.late ? `${Math.round(stop.late)} min late` : job.customer}</span>
          {(wrong || job.pinned) && (
            <svg className="mark" viewBox="0 0 16 16" aria-hidden="true">
              {wrong ? <path d="M8 1.5 15 14H1zM8 6v4M8 11.6v.6" /> : <path d="M4 7h8v7H4zM5.5 7V4.8a2.5 2.5 0 0 1 5 0V7" />}
            </svg>
          )}
        </>
      ),
    };
  };

  if (!day.techs.length) return <p className="empty">No technicians yet. Add them under Shop, from a file or one at a time.</p>;
  return (
    <>
      <section className={`tray ${over === "tray" ? "over" : ""}`} aria-label="Jobs nobody is on" {...target(null)}>
        <h2>{waiting.length ? `${count(waiting.length, "job")} nobody is on` : "Every job has someone on it"}</h2>
        {waiting.length > 0 && <ul>{waiting.map((j) => <li key={j.id}><button {...card(j)} /></li>)}</ul>}
      </section>
      <div className="scroll" tabIndex={0} role="region" aria-label="Technicians by hour">
        <div className="grid">
          <div className="hours" aria-hidden="true">
            {marks.map((m) => <span key={m} style={{ left: x(m) }}>{showTime(m).replace(":00", "")}</span>)}
          </div>
          <ul className="rows">
            {day.techs.map((t) => (
              <li key={t.id} className={`${t.out ? "out" : ""} ${over === t.id ? "over" : ""}`}>
                <div className="who">
                  <h3>{t.name}</h3>
                  <p>{t.skills.join(", ")}</p>
                  <button className="link" aria-label={t.out ? `Put ${t.name} back on` : `Take ${t.name} off today`} onClick={() => change(editTech(day, t.id, { out: !t.out }))}>{t.out ? "Put back on" : "Take off today"}</button>
                </div>
                <div className="lane" style={{ "--hours": marks.length } as React.CSSProperties} {...target(t.id)}>
                  <span className="shift" style={{ left: x(t.start), width: w(t.end - t.start) }} />
                  {now >= lo && now <= hi && <span className="now" style={{ left: x(now) }} />}
                  <ol>
                    {stops[t.id].map((s) => (
                      <li key={s.job}>
                        {s.drive > 0 && <span className="road" title={`${Math.round(s.drive)} min drive`} style={{ left: x(s.start - s.drive), width: w(s.drive) }} />}
                        <button {...card(jobs.get(s.job)!, s)} style={{ left: x(s.start), width: w(s.end - s.start) }} />
                      </li>
                    ))}
                  </ol>
                  {t.out && <p className="note">Off today</p>}
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>
      <ul className="key" aria-label="Colours">
        {[...new Set(day.jobs.map((j) => tradeClass(j.skill)))].map((s) => <li key={s}><span className={`swatch ${s}`} />{s}</li>)}
        <li><span className="swatch road" />drive</li>
      </ul>
    </>
  );
}
