import { zipOf } from "./drive.ts";
import { readTime, readWindow } from "./time.ts";
import type { Priority } from "./types.ts";

export interface Kind { type: string; skill: string; minutes: number; words: RegExp; aged?: boolean }

/** Kinds of job the app knows by the words people use. A shop's own kinds still work: they come in with their skill. */
export const KINDS: Kind[] = [
  { type: "Gas leak", skill: "plumbing", minutes: 90, words: /\bgas (?:leak|smell)|smell(?:s|ing)? (?:of |like )?gas\b/i },
  { type: "Burst pipe", skill: "plumbing", minutes: 120, words: /\bburst|pipe (?:broke|split|froze)|frozen pipe|flood(?:ed|ing)|water (?:is )?(?:pouring|everywhere|gushing)/i },
  { type: "Sewer backup", skill: "drains", minutes: 120, words: /\bsewer|sewage|backing up|backed up|main line/i },
  { type: "Water heater", skill: "plumbing", minutes: 120, words: /\bwater heater|no hot water|hot water (?:is )?(?:out|gone|not)|tankless/i, aged: true },
  { type: "No heat", skill: "heating", minutes: 90, words: /\bno heat|furnace|boiler|heat(?:er|ing)? (?:is )?(?:out|not|isn't|won't|stopped)/i, aged: true },
  { type: "No cooling", skill: "cooling", minutes: 90, words: /\bno (?:ac|a\/c|cooling|cold air)|(?:\bac|\ba\/c|air condition\w*) (?:is )?(?:out|not|isn't|won't|stopped|blowing)|warm air/i, aged: true },
  { type: "Drain clog", skill: "drains", minutes: 60, words: /\bclog\w*|drain (?:is )?(?:slow|stuck|blocked)|slow drain|won't drain|blocked drain/i },
  { type: "Toilet repair", skill: "plumbing", minutes: 60, words: /\btoilet/i },
  { type: "Leak", skill: "plumbing", minutes: 75, words: /\bleak\w*|dripp\w+|faucet/i },
  { type: "Panel or outlet", skill: "electrical", minutes: 90, words: /\bbreaker|electrical panel|outlets?\b|no power|sparks?\b|wiring/i },
  { type: "Tune-up", skill: "heating", minutes: 60, words: /\btune-?up|maintenance|check-?up|annual service/i },
];

/** Every kind the words fit, the most pressing first. */
export const kindsIn = (text: string): Kind[] => KINDS.filter((k) => k.words.test(text));

export const DANGER = /\bsmell(?:s|ing)? (?:of |like )?gas\b|\bgas (?:leak|smell)|\bcarbon monoxide|\bco (?:alarm|detector)|\bsparks?\b|\bburning smell|\bsmell(?:s|ing)? (?:of |like )?(?:smoke|burning)/i;
const URGENT = /\bburst|flood|pouring|gushing|everywhere|sewage|emergency|right away|as soon as|asap|no heat|(?:heat|furnace) (?:is )?out|newborn|baby|elderly|oxygen/i;

/** "is 12 years old", "about 15 yrs", "from 2009" */
export function ageIn(text: string, year = new Date().getFullYear()): number | undefined {
  const years = /\b(\d{1,2})[ -]*(?:years?|yrs?)(?:[ -]*old)?\b/i.exec(text);
  if (years) return +years[1];
  const made = /\b(?:from|installed in|put in in|since|back in|made in) ((?:19|20)\d{2})\b/i.exec(text);
  return made && +made[1] <= year ? year - +made[1] : undefined;
}

export interface Check { id: string; label: string; ok: boolean; say: string }

export interface Heard {
  customer: string;
  phone: string;
  zip: string;
  kind?: Kind;
  priority: Priority;
  window?: [number, number];
  age?: number;
  /** What the caller said was wrong, word for word. */
  notes: string;
  danger: boolean;
  checks: Check[];
}

interface Line { office: boolean; text: string }

/** Splits "Agent: ..." and "Caller: ..." lines. Whoever speaks first in a call answered it. */
export function readLines(text: string): Line[] {
  const lines: { who: string; text: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:\[?\d{1,2}:\d{2}(?::\d{2})?\]?\s*)?([A-Za-z][\w .'-]{0,24}?)(?:\s*\(?\d{1,2}:\d{2}(?::\d{2})?\)?)?:\s*(.*)$/.exec(raw);
    if (m) lines.push({ who: m[1].toLowerCase(), text: m[2] });
    else if (raw.trim() && lines.length) lines.at(-1)!.text += ` ${raw.trim()}`;
    else if (raw.trim()) lines.push({ who: "", text: raw.trim() });
  }
  const office = /agent|csr|office|dispatch|rep\b|shop|receptionist|operator/;
  const named = lines.some((l) => office.test(l.who));
  return lines.map((l) => ({ office: named ? office.test(l.who) : l.who !== "" && l.who === lines[0].who, text: l.text }));
}

const digits = (s: string) => s.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");

/** Reads a call transcript into a job and marks how the call was handled. No model: it looks for the words. */
export function hear(transcript: string): Heard {
  const lines = readLines(transcript);
  const all = lines.map((l) => l.text).join("\n");
  const caller = lines.filter((l) => !l.office).map((l) => l.text).join("\n");
  const office = lines.filter((l) => l.office).map((l) => l.text).join("\n");
  const phone = /(?:\+?1[ .-]?)?\(?\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}\b/.exec(all)?.[0] ?? "";
  const rest = all.replace(phone, " ");
  const zip = [...rest.matchAll(/\b\d{5}\b(?!\s+[A-Z][a-z]+ (?:St|Ave|Rd|Dr|Blvd|Ln|Street|Avenue|Road|Drive|Lane))/g)].at(-1)?.[0] ?? "";
  const name = /\b(?:my name is|this is|my name's|i'm|it's) ([A-Z][a-z'-]+(?: [A-Z][a-z'-]+)?)/i.exec(caller);
  const customer = name && /^[A-Z]/.test(name[1]) ? name[1].match(/^[A-Z][\w'-]+(?: [A-Z][\w'-]+)?/)![0] : "";
  const kind = kindsIn(caller)[0] ?? kindsIn(all)[0];
  const trouble = caller.split("\n").find((l) => kind?.words.test(l)) ?? caller.split("\n").sort((a, b) => b.length - a.length)[0] ?? "";
  const danger = DANGER.test(caller);

  const span = /\b(\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?)\s*(?:-|–|to|and)\s*(\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?)(?![\d-]|\s*(?:years?|yrs?|minutes?|mins?|hours?|dollars|%))/gi;
  const window = [...office.matchAll(span)].map((m) => readWindow(`${m[1]}-${m[2]}`)).filter((w) => w !== null).at(-1);
  const at = window ? undefined : /\bat (\d{1,2}(?::\d{2})?\s*[ap]\.?m\b)/i.exec(office)?.[1];
  const point = at ? readTime(at) : null;

  const checks: Check[] = [
    { id: "need", label: "Asked what's wrong", ok: /\bwhat(?:'s| is| seems)? (?:going on|the (?:problem|matter|trouble|issue)|wrong|happening)|how can (?:i|we) help|tell me (?:more|what)|what can (?:i|we) do/i.test(office), say: "What's going on, and when did it start?" },
    { id: "address", label: "Took the address", ok: /\baddress|zip code|where (?:are you|is the)/i.test(office), say: "What's the address, with the ZIP code?" },
    { id: "phone", label: "Took a phone number", ok: /\b(?:phone|number|call you back|reach you)\b/i.test(office), say: "What's the best number to reach you on?" },
    ...(kind?.aged ? [{ id: "age", label: "Asked how old the equipment is", ok: /\bhow old|what year|when was (?:it|that|the)|age of/i.test(office), say: `How old is the ${kind.skill === "plumbing" ? "water heater" : "system"}, roughly?` }] : []),
    ...(danger ? [{ id: "safety", label: "Told the caller to get out first", ok: /\b(?:leave|get (?:everyone )?out|go outside|evacuate|step outside|911|gas company|shut (?:it )?off|turn (?:it )?off)/i.test(office), say: "Please leave the house now and call 911 or the gas company from outside. We'll stay in touch." }] : []),
    { id: "offer", label: "Offered a time", ok: !!window || !!at || /\b(?:today|tomorrow|this (?:morning|afternoon)|between|slot|opening|available)\b/i.test(office), say: "We can have someone there today between 1 and 3. Does that work?" },
    { id: "close", label: "Confirmed the booking", ok: /\b(?:you're|you are|got you|all) (?:all )?(?:set|booked|scheduled)|see you|(?:he|she|they|someone|technician|\b[A-Z][a-z]+)(?:'ll| will) (?:be there|see you|call|text)/.test(office), say: "You're booked. You'll get a message when the technician is on the way." },
  ];
  return {
    customer, phone: digits(phone).replace(/^(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3"), zip: zip || zipOf(rest), kind,
    priority: danger || URGENT.test(caller) ? "urgent" : /\bno (?:rush|hurry)|whenever|any ?time|flexible/i.test(caller) ? "flexible" : "normal",
    window: window ?? (point !== null ? [point, point + 60] : undefined), age: ageIn(caller), notes: trouble.trim(), danger, checks,
  };
}
