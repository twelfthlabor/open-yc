import type { Place } from "./types.ts";

export function miles(a: Place, b: Place): number {
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2
    + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lng - a.lng) * r) / 2) ** 2;
  return 2 * 3958.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Minutes behind the wheel, with five to park and find the door.
 * shortcut: straight line plus 30% for bends, between ZIP code centres, with no traffic; use a routing service when minutes matter.
 */
export const driveMinutes = (a: Place, b: Place, mph: number): number => 5 + (miles(a, b) * 1.3 * 60) / mph;

/** The Census list of ZIP code centres, one "zip lat lng" a line. */
export function readZips(text: string): Map<string, Place> {
  const zips = new Map<string, Place>();
  for (const line of text.split("\n")) {
    const [zip, lat, lng] = line.split(" ");
    if (zip?.length === 5) zips.set(zip, { lat: +lat, lng: +lng });
  }
  return zips;
}

export const zipOf = (text: string): string => /\b(\d{5})(?:-\d{4})?\s*$/.exec(text.trim())?.[1] ?? "";
