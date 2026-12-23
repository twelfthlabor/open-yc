import { TOWN } from "../../../src/core/sample.ts";
import type { Place } from "../../../src/core/types.ts";

export type Point = [number, number];
export const WIDE = 1000;
export const TALL = 900;

const lats = TOWN.map(([, lat]) => lat);
const lngs = TOWN.map(([, , lng]) => lng);
const [south, north, west, east] = [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)];
const PAD = 60;
export const spot = ({ lat, lng }: Place): Point => [
  PAD + ((lng - west) / (east - west)) * (WIDE - 2 * PAD),
  PAD + ((north - lat) / (north - south)) * (TALL - 2 * PAD),
];

const towns = TOWN.map(([, lat, lng]) => spot({ lat, lng }));
const far = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Joins two places when no third one lies between them. Drawn roads, not real ones. */
export const ROADS: [number, number][] = towns.flatMap((a, i) => towns.flatMap((b, j): [number, number][] => {
  if (j <= i) return [];
  const middle: Point = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  return towns.some((c, k) => k !== i && k !== j && far(c, middle) < far(a, b) / 2) ? [] : [[i, j]];
}));
export const roadPoints = ROADS.map(([a, b]) => [towns[a], towns[b]] as const);

const known = new Map<string, Point[]>();
const at = (p: Place) => TOWN.findIndex(([, lat, lng]) => lat === p.lat && lng === p.lng);

/** The shortest way along the drawn roads. */
export function way(from: Place, to: Place): Point[] {
  const [start, end] = [at(from), at(to)];
  const key = `${start}-${end}`;
  const had = known.get(key);
  if (had) return had;
  const cost = towns.map((_, i) => (i === start ? 0 : Infinity));
  const back = towns.map(() => -1);
  const open = new Set(towns.keys());
  while (open.size) {
    const here = [...open].reduce((a, b) => (cost[b] < cost[a] ? b : a));
    open.delete(here);
    if (here === end) break;
    for (const [a, b] of ROADS) {
      const next = a === here ? b : b === here ? a : -1;
      if (next < 0) continue;
      const c = cost[here] + far(towns[here], towns[next]);
      if (c < cost[next]) { cost[next] = c; back[next] = here; }
    }
  }
  const path: Point[] = [];
  for (let i = end; i >= 0; i = back[i]) path.unshift(towns[i]);
  known.set(key, path);
  return path;
}

export function along(path: Point[], share: number): Point {
  const lengths = path.slice(1).map((p, i) => far(path[i], p));
  let left = share * lengths.reduce((a, b) => a + b, 0);
  for (const [i, length] of lengths.entries()) {
    if (left <= length) {
      const k = length ? left / length : 0;
      return [path[i][0] + (path[i + 1][0] - path[i][0]) * k, path[i][1] + (path[i + 1][1] - path[i][1]) * k];
    }
    left -= length;
  }
  return path.at(-1)!;
}
