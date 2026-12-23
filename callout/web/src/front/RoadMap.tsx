import { memo } from "react";
import type { Stop } from "../../../src/core/plan.ts";
import type { Day, Job } from "../../../src/core/types.ts";
import { tradeClass } from "../words.ts";
import { along, roadPoints, spot, TALL, way, WIDE, type Point } from "./roads.ts";
import { where } from "./run.ts";

const line = (points: readonly Point[]) => points.map((p) => p.map((n) => n.toFixed(1)).join(",")).join(" ");
/** Several jobs can share a ZIP code, so they stand round its centre. */
const beside = ([x, y]: Point, i: number, of: number): Point => {
  const turn = (i / of) * 2 * Math.PI - Math.PI / 2;
  return of < 2 ? [x, y] : [x + 17 * Math.cos(turn), y + 17 * Math.sin(turn)];
};

const Roads = memo(() => (
  <g className="roads">
    {roadPoints.map((p, i) => <polyline key={i} className="tar" points={line(p)} />)}
    {roadPoints.map((p, i) => <polyline key={i} className="paint" points={line(p)} />)}
  </g>
));

const Pins = memo(({ jobs, over }: { jobs: Job[]; over: Set<string> }) => {
  const shared = Map.groupBy(jobs, (j) => j.zip);
  return (
    <g>
      {jobs.map((j) => {
        const same = shared.get(j.zip)!;
        const [x, y] = beside(spot(j.place!), same.indexOf(j), same.length);
        return (
          <g key={j.id} className={`pin ${tradeClass(j.skill)} ${over.has(j.id) ? "over" : ""}`} transform={`translate(${x} ${y})`}>
            <circle r="12" />
            {over.has(j.id) ? <path d="M-5 0 -1.5 4 5-4" /> : j.priority === "urgent" && <path d="M0-6V1M0 5v.5" />}
          </g>
        );
      })}
    </g>
  );
}, (a, b) => a.jobs === b.jobs && a.over.size === b.over.size);

interface Props { day: Day; stops: Record<string, Stop[]>; t: number; shown: string[] }

export function RoadMap({ day, stops, t, shown }: Props) {
  const over = new Set(Object.values(stops).flat().filter((s) => s.end <= t).map((s) => s.job));
  const place = new Map(day.jobs.map((j) => [j.id, j.place!]));
  const vans = day.techs.map((tech) => ({ tech, now: where(day, stops, tech.id, t) }));
  const parked = Map.groupBy(vans.filter((v) => v.now.doing !== "driving"), (v) => `${v.now.to.lat},${v.now.to.lng}`);
  return (
    <svg className="map" viewBox={`0 0 ${WIDE} ${TALL}`} role="img" aria-label="Road map of the shop's vans and jobs around Sacramento">
      <Roads />
      {shown.map((id) => {
        const left = (stops[id] ?? []).filter((s) => s.start > t);
        const from = vans.find((v) => v.tech.id === id)!.now.from;
        const legs = left.map((s, i) => way(i ? place.get(left[i - 1].job)! : from, place.get(s.job)!));
        return legs.map((leg, i) => <polyline key={`${id}-${left[i].job}`} className="route" pathLength={1} points={line(leg)} />);
      })}
      <Pins jobs={day.jobs} over={over} />
      {vans.map(({ tech, now }) => {
        const [x, y] = now.doing === "driving" ? along(way(now.from, now.to), now.along) : spot(now.to);
        const next = parked.get(`${now.to.lat},${now.to.lng}`)?.findIndex((v) => v.tech === tech) ?? 0;
        return (
          <g key={tech.id} className={`van ${now.doing}`} transform={`translate(${x} ${y - 24 - Math.max(0, next) * 30})`}>
            <rect x="-22" y="-14" width="44" height="28" rx="7" />
            <text y="6">{tech.name.split(" ").map((w) => w[0]).join("")}</text>
          </g>
        );
      })}
    </svg>
  );
}
