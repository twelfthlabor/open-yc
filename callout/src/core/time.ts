/** "8:30 AM", "2pm", "14:00" and "8" as minutes after midnight, or null. */
export function readTime(text: string): number | null {
  const m = /^\s*(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*([ap])?\.?(?:m\.?)?\s*$/i.exec(text);
  if (!m) return null;
  let hour = +m[1];
  const minute = +(m[2] ?? 0);
  if (minute > 59 || hour > 23 || (m[3] && (hour < 1 || hour > 12))) return null;
  if (m[3]) hour = (hour % 12) + (m[3].toLowerCase() === "p" ? 12 : 0);
  return hour * 60 + minute;
}

/** "8am-12pm", "8-10", "1 to 3 pm". An hour with no am or pm is taken to be in working hours. */
export function readWindow(text: string): [number, number] | null {
  const parts = text.split(/\s*(?:-|–|—|\bto\b)\s*/i);
  if (parts.length !== 2) return null;
  const half = (s: string) => /([ap])\.?m?\.?\s*$/i.exec(s)?.[1].toLowerCase();
  const day = (s: string) => {
    const t = readTime(s);
    return t === null ? null : !half(s) && !/^\s*(0\d|1[3-9]|2\d)/.test(s) && t < 7 * 60 ? t + 720 : t;
  };
  const to = day(parts[1]);
  if (to === null) return null;
  let from = day(parts[0]);
  if (from === null) return null;
  // "1-3pm": the first hour takes the second one's half of the day when that still puts it first.
  if (!half(parts[0]) && half(parts[1])) {
    const same = readTime(parts[0] + half(parts[1])!);
    if (same !== null && same <= to) from = same;
  }
  return from <= to ? [from, to] : null;
}

export function showTime(minutes: number): string {
  const t = Math.round(minutes);
  const hour = Math.floor(t / 60) % 24;
  return `${hour % 12 || 12}:${String(t % 60).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}
