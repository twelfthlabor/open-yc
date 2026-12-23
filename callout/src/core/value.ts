import type { Past } from "./types.ts";

/** A water heater or furnace past this age is usually a replacement talk, not a repair. */
export const OLD = 10;

/** How many of the shop's own jobs a guess counts for against one person's record. */
const TRUST = 8;

export interface Odds { rate: number; ticket: number; jobs: number }

/** One group's record, pulled towards a wider group's so that three lucky jobs don't make a star. */
function pull(rows: readonly Past[], wider: Odds): Odds {
  const sales = rows.filter((r) => r.sold);
  return {
    rate: (sales.length + TRUST * wider.rate) / (rows.length + TRUST),
    ticket: (sales.reduce((s, r) => s + r.amount, 0) + TRUST * wider.ticket) / (sales.length + TRUST),
    jobs: rows.length,
  };
}

/** What a technician is likely to sell on a kind of job, learned from the shop's finished ones. */
export function learn(history: readonly Past[]): (tech: string, type: string, age?: number) => Odds {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const sales = history.filter((r) => r.sold);
  const shop: Odds = {
    rate: history.length ? sales.length / history.length : 0,
    ticket: sales.length ? sales.reduce((s, r) => s + r.amount, 0) / sales.length : 0,
    jobs: history.length,
  };
  const known = new Map<string, Odds>();
  return (tech, type, age) => {
    const old = age === undefined ? undefined : age >= OLD;
    const key = JSON.stringify([tech.toLowerCase(), type.toLowerCase(), old]);
    const found = known.get(key);
    if (found) return found;
    let odds = shop;
    let rows = history.filter((r) => same(r.type, type));
    odds = pull(rows, odds);
    if (old !== undefined) {
      const aged = rows.filter((r) => r.age !== undefined && r.age >= OLD === old);
      if (aged.length) { rows = aged; odds = pull(rows, odds); }
    }
    odds = pull(rows.filter((r) => same(r.tech, tech)), odds);
    known.set(key, odds);
    return odds;
  };
}

export const worth = (odds: Odds): number => odds.rate * odds.ticket;
