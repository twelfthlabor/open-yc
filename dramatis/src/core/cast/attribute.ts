// Finds who speaks each line, with rules only: no model and no network. The LLM pass in llm.ts can
// refine the result, but this has to stand alone because the hosted app runs without a key.
import type { Gender } from "../types.ts";

export interface Segment {
  kind: "quote" | "narration";
  text: string;
}

export interface ScriptLine {
  text: string;
  speaker: string;
  isSpoken: boolean;
  /** 1 is an explicit tag; lower values are inferred from context. */
  confidence: number;
  role: "story" | "heading";
  /** Which input paragraph this came from, so callers can map lines back to chapters. */
  paragraph: number;
}

export interface Character {
  name: string;
  gender: Gender;
  lines: number;
}

export const NARRATOR = "Narrator";
const MAX_LINE_CHARS = 320;
/** How many paragraphs someone stays in mind without being mentioned. */
const SCENE = 5;

const VERBS = new Set(
  "said says say asked asks replied replies answered answers whispered whispers shouted shouts yelled yells cried cries called calls muttered mutters murmured murmurs exclaimed exclaims added adds continued continues demanded demands snapped snaps growled growls hissed hisses sighed sighs laughed laughs groaned groans moaned moans gasped gasps breathed breathes stammered stammers stuttered stutters began begins insisted insists agreed agrees suggested suggests offered offers observed observes remarked remarks noted notes explained explains admitted admits warned warns told tells screamed screams roared roars barked barks sneered sneers scoffed scoffs teased teases joked jokes retorted retorts protested protests pleaded pleads begged begs repeated repeats returned rejoined interrupted interrupts inquired inquires enquired queried wondered wonders thought thinks drawled drawls grunted grunts mumbled mumbles sobbed sobs ordered orders commanded commands announced announces declared declares responded responds concluded concludes corrected corrects assured assures chuckled chuckles giggled giggles smiled smiles nodded nods grinned grins went cooed croaked rasped".split(" "),
);
const TITLES = "Mr|Mrs|Ms|Miss|Mx|Dr|Prof|Professor|Sir|Lady|Lord|Madam|Madame|Captain|Capt|Colonel|Col|Major|General|Sergeant|Sgt|Lieutenant|Lt|Father|Mother|Sister|Brother|Uncle|Aunt|Auntie|Grandma|Grandpa|Old|Young|Little|King|Queen|Prince|Princess|Count|Countess|Duke|Duchess|Baron|Baroness|Inspector|Detective|Judge|Doctor|Nurse|Master|Mistress|Reverend|Rev";
const NAME_WORD = "\\p{Lu}[\\p{L}'’-]*";
const NAME = `(?:(?:${TITLES})\\.?\\s+)?${NAME_WORD}(?:\\s+(?:(?:de|du|van|von|der|la|le)\\s+){0,2}${NAME_WORD}){0,2}`;
const MALE_TITLE = /^(?:Mr|Sir|Lord|Father|Brother|Uncle|Grandpa|King|Prince|Count|Duke|Baron|Master|Reverend|Rev)\b/;
const FEMALE_TITLE = /^(?:Mrs|Ms|Miss|Lady|Madam|Madame|Mother|Sister|Aunt|Auntie|Grandma|Queen|Princess|Countess|Duchess|Baroness|Mistress)\b/;
const ROLE_NAME = /^The\s/;
const HONORIFIC = new RegExp(`^(?:${TITLES})\\.?$`);
const NOT_NAME_WORDS = new Set(
  "I He She They We You It This That These Those There Here Then And But So Now When While As After Before If Though Although Because Yet Nor Or For Her His Their Our My Your Its The A An One Two Three Nobody Somebody Everyone Someone Everybody Anyone Nothing Something What Who Why How Where Which Yes No Oh Ah Well Still Again Just Only Even Once Soon Later Finally Suddenly God Lord Sir Madam Hence Whereas Whereupon Till Until Upon Thereupon Presently Meanwhile Instantly Thus Perhaps Indeed Not Never At In On To From With Without By All Both Each Every Some Any Such Another Other Neither Either Being Having".split(" "),
);
/** "Lord," alone is an exclamation, and "Lord Henry" is a man. */
const startsLikeName = (words: string[]) => !NOT_NAME_WORDS.has(words[0]) || (words.length > 1 && HONORIFIC.test(words[0]));
const PERSON_NOUNS = new Set(
  "man woman boy girl stranger child lad lass fellow gentleman lady old-man youth driver guard soldier sailor captain clerk priest doctor nurse servant maid butler waiter waitress cook farmer king queen prince princess knight wizard witch officer detective inspector sergeant teacher student professor judge lawyer merchant shopkeeper innkeeper landlord landlady keeper mother father brother sister son daughter uncle aunt husband wife widow visitor newcomer nanny other gamekeeper policeman valet porter solicitor".split(" "),
);
const MALE_NOUNS = new Set("man boy lad fellow gentleman father brother son uncle husband king prince waiter butler sir policeman valet priest papa landlord footman coachman".split(" "));
const FEMALE_NOUNS = new Set("woman girl lass lady mother sister daughter aunt wife widow queen princess waitress maid witch landlady nurse nanny governess housekeeper mamma mama".split(" "));
const FEMALE_NAMES = new Set(
  "anna mary elizabeth sarah emma jane alice lucy mina marta maria ann anne catherine kate katherine margaret helen laura rose sophie sophia jenny jennifer lily grace amy emily hannah olivia isabella ava mia charlotte amelia nora clara julia susan ruth rebecca rachel esther martha beth meg jo wendy dorothy irene eleanor harriet fanny".split(" "),
);
const MALE_NAMES = new Set(
  "john james william george thomas henry charles edward robert michael david peter paul mark luke matthew tom harry jack sam ben daniel joseph adam noah tyler oliver arthur sherlock jonathan frederick philip richard stephen simon hugh walter albert alfred frank fred bob bill mike steve tobias crane".split(" "),
);
const KIN = new Set("father mother dad mum mom mama mamma papa nanny nurse grandfather grandmother grandpa grandma".split(" "));
const SMALL_WORDS = new Set("with in on at to from as who and but of for by when while after before then without into over under again at".split(" "));
/** Words for someone already in the scene, not a role of their own: "said the man". */
const GENERIC_NOUNS = new Set("man woman boy girl child lad lass fellow gentleman lady stranger youth other".split(" "));
const KIN_VOCATIVES = new Set("father mother dad daddy mum mom mama papa uncle aunt grandfather grandmother grandpa grandma sir madam".split(" "));

// ---- Splitting a paragraph into quotes and narration ----

type QuoteStyle = "double" | "single";

export function detectQuoteStyle(text: string): QuoteStyle {
  const double = (text.match(/["“”]/g) ?? []).length;
  const singleOpen = (text.match(/(?:^|[\s(—–-])['‘](?=\p{L})/gmu) ?? []).length;
  return double >= 2 || double >= singleOpen ? "double" : "single";
}

export function segmentParagraph(paragraph: string, style: QuoteStyle = "double"): Segment[] {
  return style === "double" ? segmentDouble(paragraph) : segmentSingle(paragraph);
}

function segmentDouble(p: string): Segment[] {
  const out: Segment[] = [];
  let buf = "";
  let inQuote = false;
  const flush = (kind: Segment["kind"]) => {
    const text = buf.trim();
    if (text) out.push({ kind, text });
    buf = "";
  };
  for (const ch of p) {
    const opens = ch === "“" || (ch === '"' && !inQuote);
    const closes = ch === "”" || (ch === '"' && inQuote);
    if (opens && !inQuote) {
      flush("narration");
      inQuote = true;
    } else if (closes && inQuote) {
      flush("quote");
      inQuote = false;
    } else if (ch !== "“" && ch !== "”" && ch !== '"') {
      buf += ch;
    }
  }
  flush(inQuote ? "quote" : "narration");
  return out;
}

/** British style: the hard part is that an apostrophe looks like a closing quote. */
function segmentSingle(p: string): Segment[] {
  const out: Segment[] = [];
  let buf = "";
  let inQuote = false;
  const flush = (kind: Segment["kind"]) => {
    const text = buf.trim();
    if (text) out.push({ kind, text });
    buf = "";
  };
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    const prev = p[i - 1] ?? " ";
    const next = p[i + 1] ?? " ";
    if (ch === "‘" || (ch === "'" && !inQuote && /[\s(—–-]/.test(prev) && /\p{L}/u.test(next))) {
      if (!inQuote) {
        flush("narration");
        inQuote = true;
        continue;
      }
    }
    if ((ch === "’" || ch === "'") && inQuote && /[\s.,;:!?—–)]/.test(next) && /[\p{L}.,!?—–]/u.test(prev) && (!/\p{L}/u.test(prev) || /\s/.test(next) === false || i === p.length - 1 || closesAfterWord(p, i))) {
      flush("quote");
      inQuote = false;
      continue;
    }
    buf += ch;
  }
  flush(inQuote ? "quote" : "narration");
  return out;
}

/** "the dogs' bones" stays inside the quote; "he's gone' said" closes it. */
function closesAfterWord(p: string, i: number): boolean {
  const after = p.slice(i + 1).trimStart();
  return !after || /^(?:\p{Ll}+ly\s+)?(?:said|asked|he|she|I|replied|cried|answered)\b/u.test(after) || /^\p{Lu}/u.test(after);
}

// ---- Who a piece of narration names as the speaker ----

/** "Hence Cecil" is a sentence opener and then a name. */
const OPENER = /^(?:Whereupon|Whereas|Hence|Till|Until|Upon|Thereupon|Presently|Meanwhile|Instantly|Once|Again|Thus|Then|When|While|As|After|Before|But|And|So|Now|Here|There|Only|Even|If|Though|Perhaps|Indeed)\s/;

type Mention = { type: "name"; name: string } | { type: "pron"; gender: Gender } | { type: "desc"; noun: string } | { type: "first" };

function mentionFrom(subject: string): Mention | null {
  const s = subject.trim().replace(/['’]s$/, "").split(/--|—/)[0].trim();
  if (HONORIFIC.test(s) || /^(?:I|He|She|We|You|They|It|Who)['’]/.test(s)) return null;
  const low = s.toLowerCase();
  if (low === "he") return { type: "pron", gender: "male" };
  if (low === "she") return { type: "pron", gender: "female" };
  if (low === "i") return { type: "first" };
  // "the Hatter", "the March Hare": a capitalized role is that character's name.
  const titled = s.match(/^[Tt]he\s+(\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*){0,2})$/u);
  if (titled) return { type: "name", name: `The ${titled[1]}` };
  const desc = low.match(/^(?:the|a|an|that|this)\s+(?:[\p{L}-]+\s+){0,2}([\p{L}-]+)$/u);
  if (desc) return PERSON_NOUNS.has(desc[1]) ? { type: "desc", noun: low.replace(/^(?:a|an|that|this)\s/, "the ") } : null;
  if (new RegExp(`^${NAME}$`, "u").test(s) && (startsLikeName(s.split(/\s+/)) || OPENER.test(s))) {
    if (OPENER.test(s)) return mentionFrom(s.replace(/^\S+\s+/, ""));
    return { type: "name", name: s };
  }
  return null;
}

const SUBJECT = `(he|she|i|He|She|I|(?:[Tt]he|[Aa]n?|[Tt]hat|[Tt]his)\\s+(?:[\\p{L}-]+\\s+){0,2}[\\p{L}-]+|${NAME})`;
const ADVERB = "(?:\\p{L}+ly\\s+)?";

/** "said the second gentleman with some wonder": the words after "the" that name the speaker. */
function roleAfterVerb(rest: string): Mention | null {
  const words = rest.match(/^(?:the|a|an|that|this|another)\s+((?:[\p{L}'’-]+\s*){1,5})/iu)?.[1].trim().split(/\s+/);
  if (!words) return null;
  const capital = words.findIndex((w) => /^\p{Lu}/u.test(w));
  if (capital >= 0 && capital <= 2) {
    const name = words.slice(capital).filter((_, i, all) => all.slice(0, i + 1).every((x) => /^\p{Lu}/u.test(x)));
    // "the sleepy Noah" is Noah, and "the Professor" is known by that.
    return mentionFrom(capital ? name.join(" ") : `the ${name.join(" ")}`);
  }
  const person = words.findIndex((w) => PERSON_NOUNS.has(w));
  if (person >= 0) return { type: "desc", noun: `the ${words.slice(0, person + 1).join(" ")}` };
  // Anything that speaks is someone: "said the gamekeeper".
  const end = words.findIndex((w, i) => i > 0 && (/ly$|ing$/.test(w) || SMALL_WORDS.has(w)));
  return { type: "desc", noun: `the ${words.slice(0, end < 0 ? Math.min(words.length, 2) : end).join(" ")}` };
}

/** "said Marta", "he said", "the stranger replied", right after a quote. */
export function tagAfterQuote(narration: string): Mention | null {
  const s = narration.replace(/^[,;:—–-]+\s*/, "");
  const inverted = s.match(new RegExp(`^${ADVERB}([\\p{L}]+)\\s+${SUBJECT}(?=[\\s,.;:!?—–-]|$)`, "u"));
  const verb = s.match(new RegExp(`^${ADVERB}(\\p{L}+)\\s+(.*)$`, "us"));
  if (verb && VERBS.has(verb[1].toLowerCase())) {
    const role = roleAfterVerb(verb[2]);
    if (role) return role;
    const kin = verb[2].match(/^\p{Ll}+/u)?.[0];
    if (kin && KIN.has(kin)) return { type: "desc", noun: `the ${kin}` };
  }
  if (inverted && VERBS.has(inverted[1].toLowerCase())) {
    const m = mentionFrom(inverted[2]);
    if (m) return m;
  }
  // "faltered Lucy", "shrieked Diana": with the name after it, nearly any past tense is a tag.
  const named = s.match(new RegExp(`^${ADVERB}\\p{Ll}{2,}ed\\s+(${NAME})(?=[\\s,.;:!?—–-]|$)`, "u"));
  if (named) {
    const m = mentionFrom(named[1]);
    if (m) return m;
  }
  const normal = s.match(new RegExp(`^${SUBJECT}\\s+${ADVERB}([\\p{L}]+)`, "u"));
  if (normal && VERBS.has(normal[2].toLowerCase())) return mentionFrom(normal[1]);
  return null;
}

/** "Then Marta said," or "He turned and said:" right before a quote. */
export function tagBeforeQuote(narration: string): Mention | null {
  const clause = narration.split(/(?<=[.!?])\s+/).pop() ?? narration;
  if (!/[,:—–-]\s*$/.test(clause)) return null;
  const words = clause.replace(/[,:—–-]+\s*$/, "");
  const end = words.match(new RegExp(`${SUBJECT}\\s+${ADVERB}([\\p{L}]+)(?:\\s+[\\p{L}'’-]+){0,4}$`, "u"));
  if (end && VERBS.has(end[2].toLowerCase())) return mentionFrom(end[1]);
  const start = words.match(new RegExp(`^(?:(?:Then|And|But|So|Now)\\s+)?${SUBJECT}\\s+\\p{Ll}`, "u"));
  return start ? mentionFrom(start[1]) : null;
}

/** The grammatical subject of an action sentence next to a quote: "She set down her scissors." */
function beatSubject(sentence: string, isName: (n: string) => boolean): Mention | null {
  const match = sentence.trim().match(new RegExp(`^(?:(?:Then|And|But|So|Now)\\s+)?${SUBJECT}\\s+\\p{Ll}`, "u"));
  if (!match) return null;
  const m = mentionFrom(match[1]);
  if (m?.type === "name" && !isName(m.name)) return null;
  return m;
}

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?…]["'”’]?)\s+(?=["'“‘]?\p{Lu})/u).filter(Boolean);
}

function vocatives(quote: string): string[] {
  const found: string[] = [];
  const add = (v?: string) => {
    if (v && startsLikeName(v.split(/\s+/))) found.push(v);
  };
  add(quote.match(new RegExp(`^(${NAME}),`, "u"))?.[1]);
  add(quote.match(new RegExp(`^(?:No|Yes|Oh|Ah|Well|Please|Thanks|Listen|Look|Wait),?\\s+(${NAME})[.,!?]`, "u"))?.[1]);
  // "I must go, Basil," and "Thank you, Mr. Bumble, sir".
  for (const m of quote.matchAll(new RegExp(`,\\s+(${NAME})(?:[.!?;]|,?$|,\\s+(?:sir|and I|but|you|I)\\b|--|—)`, "gu"))) add(m[1]);
  for (const m of quote.matchAll(new RegExp(`\\b[Mm]y (?:dear|good|dearest|poor|own)(?: (?:dear|old))? (${NAME})\\s*[,.!?;—–-]`, "gu"))) add(m[1]);
  return found;
}

// ---- Keeping track of characters ----

interface Entity {
  id: number;
  names: Set<string>;
  display: string;
  named: boolean;
  /** Spoke before anyone named them, so a later description may mean them. */
  startedUnnamed: boolean;
  gender: Gender;
  lastSpoke: number;
  /** The paragraph that last spoke of them or let them speak. */
  seen: number;
  addressed: Set<number>;
}

const stripHonorific = (name: string) => name.split(/\s+/).filter((w) => !HONORIFIC.test(w));

function genderFromName(name: string): Gender {
  if (MALE_TITLE.test(name)) return "male";
  if (FEMALE_TITLE.test(name)) return "female";
  const first = stripHonorific(name)[0]?.toLowerCase() ?? "";
  if (FEMALE_NAMES.has(first)) return "female";
  if (MALE_NAMES.has(first)) return "male";
  return "unknown";
}

function sameCharacter(a: string, b: string): boolean {
  const aw = stripHonorific(a);
  const bw = stripHonorific(b);
  if (!aw.length || !bw.length) return false;
  const ga = genderFromName(a);
  const gb = genderFromName(b);
  if ((MALE_TITLE.test(a) || FEMALE_TITLE.test(a)) && (MALE_TITLE.test(b) || FEMALE_TITLE.test(b)) && ga !== gb) return false;
  const [short, long] = aw.length <= bw.length ? [aw, bw] : [bw, aw];
  if (short.length === long.length) return short.join(" ") === long.join(" ");
  return short.every((w) => long.includes(w));
}

/** "Mr. Bennet" and "Miss Eliza Bennet" share a word but cannot be the same person. */
function compatible(a: string, b: string, hints: Map<string, Gender>): boolean {
  const known = (n: string) => {
    const g = genderFromName(n);
    return g !== "unknown" ? g : hints.get(stripHonorific(n).join(" ")) ?? "unknown";
  };
  const marriage = (n: string) => n.match(/^(Mrs|Miss)\b/)?.[1];
  if (marriage(a) && marriage(b) && marriage(a) !== marriage(b)) return false;
  const ga = known(a);
  const gb = known(b);
  if (ga !== "unknown" && gb !== "unknown" && ga !== gb) return false;
  const aw = stripHonorific(a);
  const bw = stripHonorific(b);
  if (aw.length >= 2 && bw.length >= 2) return aw.join(" ") === bw.join(" ");
  return true;
}

class Registry {
  entities: Entity[] = [];
  private byDesc = new Map<string, Entity>();
  readonly narrator: Entity;
  genderHints = new Map<string, Gender>();
  /** Pairs of names that take turns in a conversation, so they are two people: Mr. Emerson and George. */
  apart = new Set<string>();
  cleanName: (name: string) => string = (name) => name;
  /** The people most recently the subject of a sentence, newest last. */
  recent: Entity[] = [];
  /** The paragraph being read. */
  now = 0;

  constructor() {
    this.narrator = this.add(NARRATOR, true);
  }

  private add(display: string, named: boolean): Entity {
    const e: Entity = { id: this.entities.length, names: new Set([display]), display, named, startedUnnamed: !named, gender: "unknown", lastSpoke: -1, seen: -1, addressed: new Set() };
    this.entities.push(e);
    return e;
  }

  touch(e: Entity): void {
    this.recent = this.recent.filter((r) => r !== e);
    this.recent.push(e);
    e.seen = this.now;
  }

  find(name: string): Entity | undefined {
    const exact = this.entities.find((e) => e.names.has(name));
    if (exact) return exact;
    const candidates = this.entities.filter((e) => e !== this.narrator && e.named && [...e.names].some((n) => sameCharacter(n, name)) && [...e.names].every((n) => compatible(n, name, this.genderHints) && !this.apart.has(`${n}|${name}`)));
    if (candidates.length <= 1) return candidates[0];
    return [...this.recent].reverse().find((r) => candidates.includes(r)) ?? candidates[0];
  }

  named(rawName: string): Entity {
    const name = this.cleanName(rawName);
    const found = this.find(name);
    if (found) {
      found.names.add(name);
      if (stripHonorific(name).length > 0 && name.length > found.display.length) found.display = name;
      if (found.gender === "unknown") found.gender = this.genderOf(name);
      return found;
    }
    const e = this.add(name, true);
    e.gender = this.genderOf(name);
    return e;
  }

  private genderOf(name: string): Gender {
    const direct = genderFromName(name);
    if (direct !== "unknown") return direct;
    return this.genderHints.get(stripHonorific(name).join(" ")) ?? "unknown";
  }

  described(noun: string, not: (Entity | null)[] = []): Entity {
    const last = noun.split(/\s+/).pop() ?? noun;
    const gender: Gender = MALE_NOUNS.has(last) ? "male" : FEMALE_NOUNS.has(last) ? "female" : "unknown";
    const known = this.byDesc.get(noun);
    const generic = GENERIC_NOUNS.has(last);
    // "The policeman" stays the same person for longer than "the man" does.
    if (known && this.now - known.seen <= (generic ? SCENE : SCENE * 20)) return known;
    if (generic) {
      const here = [...this.recent].reverse().filter((e) => e !== this.narrator && !not.includes(e) && this.now - e.seen <= SCENE);
      const match = here.find((e) => gender !== "unknown" && e.gender === gender);
      if (match) {
        this.byDesc.set(noun, match);
        return match;
      }
    }
    // A description of someone not yet named usually means the unnamed speaker already talking.
    const unnamed = [...this.recent].reverse().find((e) => e.startedUnnamed && this.now - e.seen <= SCENE && (generic || e.display.startsWith("Unnamed")) && (gender === "unknown" || e.gender === "unknown" || e.gender === gender));
    if (unnamed) {
      if (unnamed.display.startsWith("Unnamed")) unnamed.display = capitalize(noun);
      this.byDesc.set(noun, unnamed);
      return unnamed;
    }
    const e = this.add(capitalize(noun), false);
    e.gender = gender;
    this.byDesc.set(noun, e);
    return e;
  }

  /** Leaves out `not` (the last speaker, anyone spoken to) while there is someone else it could be. */
  pronoun(gender: Gender, not: (Entity | null)[] = []): Entity {
    const newestFirst = [...this.recent].reverse();
    const all = newestFirst.filter((e) => e.gender === gender && e !== this.narrator);
    const here = all.filter((e) => this.now - e.seen <= SCENE);
    const fits = here.length ? here : all;
    // Prefer someone named: a passing "the butler" should not collect every later "he said".
    const match = fits.find((e) => !not.includes(e) && e.named) ?? fits.find((e) => !not.includes(e)) ?? fits[0];
    if (match) return match;
    const untyped = newestFirst.find((e) => e.gender === "unknown" && e !== this.narrator && e.lastSpoke >= 0);
    if (untyped) {
      untyped.gender = gender;
      return untyped;
    }
    const e = this.add(gender === "female" ? "Unnamed woman" : "Unnamed man", false);
    e.gender = gender;
    return e;
  }

  /** "His name is Mr. Crane": the unnamed character of that gender gets the name. */
  nameUnnamed(name: string, gender: Gender): void {
    if (this.find(name)) return;
    const unnamed = [...this.recent].reverse().find((e) => !e.named && (gender === "unknown" || e.gender === gender || e.gender === "unknown"));
    if (!unnamed) return;
    unnamed.names.add(name);
    unnamed.display = name;
    unnamed.named = true;
    if (unnamed.gender === "unknown") unnamed.gender = genderFromName(name);
  }

  resolve(m: Mention, not: (Entity | null)[] = []): Entity {
    if (m.type === "first") return this.narrator;
    if (m.type === "name") return this.named(m.name);
    if (m.type === "pron") return this.pronoun(m.gender, not);
    return this.described(m.noun, not);
  }
}

const sharesWord = (a: string, b: string) => stripHonorific(a).some((w) => stripHonorific(b).includes(w));

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ---- The main pass ----

interface Draft {
  seg: Segment;
  entity: Entity | null;
  confidence: number;
  heading: boolean;
  paragraph: number;
}

export interface AttributeOptions {
  /** Marks paragraphs that are headings, so they are read as narration. */
  isHeading?: (paragraph: string) => boolean;
  /** Words seen in lower case across the book; such a word at the start of a sentence is not a name. */
  corpus?: string;
}

export interface Attribution {
  lines: ScriptLine[];
  characters: Character[];
  firstPerson: boolean;
}

export function attribute(paragraphs: string[], options: AttributeOptions = {}): Attribution {
  const reg = new Registry();
  const corpus = options.corpus ?? paragraphs.join("\n");
  reg.genderHints = genderVotes(corpus);
  const style = detectQuoteStyle(corpus);
  const lower = new Set(corpus.match(/(?<![\p{L}'’])\p{Ll}[\p{L}'’-]*/gu) ?? []);
  // "May" and "Rose" are words too, but only a name has a capital in the middle of a sentence.
  const capitals = new Map<string, number>();
  for (const [, w] of corpus.matchAll(/\p{Ll},?\s+(\p{Lu}\p{Ll}[\p{L}'’-]*)/gu)) capitals.set(w.replace(/['’]s$/, ""), (capitals.get(w.replace(/['’]s$/, "")) ?? 0) + 1);
  const midSentence = new Set([...capitals].filter(([, n]) => n >= 3).map(([w]) => w));
  // "Till Elizabeth" and "Whereupon I" are a sentence opener plus a name.
  reg.cleanName = (name) => {
    const words = name.split(/\s+/);
    while (words.length > 1 && !HONORIFIC.test(words[0]) && words[0] !== "The" && !midSentence.has(words[0]) && (lower.has(words[0].toLowerCase()) || NOT_NAME_WORDS.has(words[0]) || midSentence.size > 50)) words.shift();
    return words.join(" ");
  };
  const isName = (name: string) => {
    if (ROLE_NAME.test(name) || new RegExp(`^(?:${TITLES})\\.?\\s`).test(name)) return true;
    const words = name.split(/\s+/);
    return !words.some((w) => lower.has(w.toLowerCase()) && !midSentence.has(w)) && startsLikeName(words);
  };
  // Anyone named in a dialogue tag anywhere in the book is a person, so narration can mention them
  // before they first speak.
  const people = new Set<string>();
  const narrationOnly = paragraphs.flatMap((p) => segmentParagraph(p, style)).filter((s) => s.kind === "narration").map((s) => s.text).join(" ");
  const namePattern = new RegExp(NAME, "gu");
  const tags: { name: string; at: number }[] = [];
  for (const [at, paragraph] of paragraphs.entries()) {
    const segs = segmentParagraph(paragraph, style);
    segs.forEach((seg, i) => {
      if (seg.kind !== "narration") return;
      const m = (segs[i - 1]?.kind === "quote" ? tagAfterQuote(seg.text) : null) ?? (segs[i + 1]?.kind === "quote" ? tagBeforeQuote(seg.text) : null);
      if (m?.type === "name" && isName(reg.cleanName(m.name))) {
        const name = reg.cleanName(m.name);
        people.add(name);
        if (tags.at(-1)?.at !== at) tags.push({ name, at });
      }
    });
  }
  // "Mr. Emerson" and "George" share no word, but "George Emerson" ties them together.
  const full = [...new Set([...corpus.matchAll(new RegExp(`(?<=\\p{Ll},?\\s)${NAME}`, "gu"))].map((m) => stripHonorific(m[0].replace(/['’]s$/, "")).join(" ")).filter((n) => n.includes(" ")))];
  const related = (a: string, b: string) => sharesWord(a, b) || full.some((f) => sharesWord(a, f) && sharesWord(b, f));
  const near = new Map<string, number>();
  tags.forEach((t, i) => {
    const next = tags[i + 1];
    if (!next || next.name === t.name || next.at - t.at > 2 || !related(t.name, next.name)) return;
    const key = [t.name, next.name].sort().join("|");
    near.set(key, (near.get(key) ?? 0) + 1);
  });
  // Narration that names both in one sentence is about two people as well.
  for (const s of narrationOnly.split(/(?<=[.!?])\s+/)) {
    const names = [...s.matchAll(namePattern)].map((m) => m[0].replace(/['’]s$/, "")).filter((n) => people.has(n));
    if (names.length < 2) continue;
    for (const [i, a] of names.entries()) for (const b of names.slice(i + 1)) {
      if (a === b || HONORIFIC.test(a.split(/\s+/)[0]) === HONORIFIC.test(b.split(/\s+/)[0]) || !related(a, b)) continue;
      const key = [a, b].sort().join("|");
      near.set(key, (near.get(key) ?? 0) + 1);
    }
  }
  for (const [key, times] of near) {
    if (times < 2) continue;
    const [a, b] = key.split("|");
    // The full name goes with the first name, not with "Mr." and the surname.
    const [titled, first] = HONORIFIC.test(a.split(/\s+/)[0]) ? [a, b] : [b, a];
    for (const other of [first, ...full.filter((f) => sharesWord(f, first) && sharesWord(f, titled) && f !== titled)]) reg.apart.add(`${titled}|${other}`).add(`${other}|${titled}`);
  }
  const peopleByWord = new Map<string, string>();
  for (const person of people) for (const word of stripHonorific(person)) peopleByWord.set(word, person);
  const mentionsIn = (sentence: string) => {
    const found: Entity[] = [];
    for (const match of sentence.matchAll(namePattern)) {
      const name = match[0].replace(/['’]s$/, "");
      if (HONORIFIC.test(name)) continue;
      const isPerson = people.has(name) || stripHonorific(name).some((w) => peopleByWord.has(w)) || (/^(?:Mr|Mrs|Ms|Miss|Dr|Sir|Lady|Lord)\b/.test(name) && isName(name));
      if (isPerson && startsLikeName(name.split(/\s+/))) found.push(reg.named(name));
    }
    return found;
  };
  const firstPersonHits = (narrationOnly.match(/\b(?:I|my|me|myself)\b/g) ?? []).length;
  const words = narrationOnly.split(/\s+/).length;
  const firstPerson = words > 30 && firstPersonHits / words > 0.018;
  const drafts: Draft[] = [];
  const turns: Turn[] = [];
  let lastSpeaker: Entity | null = null;
  let previousSpeaker: Entity | null = null;
  let quietParagraphs = 0;

  const learnFromNarration = (sentence: string) => {
    // The first name in a sentence is usually its subject, so it should end up the most recent.
    for (const e of mentionsIn(sentence).reverse()) reg.touch(e);
    const subject = beatSubject(sentence, isName);
    if (subject && subject.type !== "first") {
      if (subject.type === "pron" && !reg.recent.some((e) => e.gender === subject.gender)) return;
      if (subject.type === "desc") return;
      // Narration alone never creates a character: only speech does.
      const known = subject.type === "name" ? reg.find(subject.name) : reg.resolve(subject);
      if (known) reg.touch(known);
    }
    learnGender(sentence);
  };
  /** "Marta ... the lamp she was trimming" tells us Marta's gender. */
  const learnGender = (sentence: string) => {
    const name = sentence.match(new RegExp(`\\b(${NAME})\\b[^.!?]*?\\b(he|his|him|she|her)\\b`, "u"));
    if (!name) return;
    if (!startsLikeName(name[1].split(/\s+/))) return;
    const e = isName(name[1]) ? reg.find(name[1]) : undefined;
    if (e && e.gender === "unknown") e.gender = /^(?:she|her)$/.test(name[2]) ? "female" : "male";
  };

  paragraphs.forEach((paragraph, index) => {
    reg.now = index;
    const heading = options.isHeading?.(paragraph) ?? false;
    if (heading) {
      drafts.push({ seg: { kind: "narration", text: paragraph }, entity: reg.narrator, confidence: 1, heading: true, paragraph: index });
      lastSpeaker = previousSpeaker = null;
      return;
    }
    const segs = segmentParagraph(paragraph, style);
    const hasQuote = segs.some((s) => s.kind === "quote");
    if (!hasQuote) {
      quietParagraphs++;
      if (quietParagraphs >= 3) lastSpeaker = previousSpeaker = null;
      for (const s of sentences(paragraph)) learnFromNarration(s);
      drafts.push({ seg: { kind: "narration", text: paragraph }, entity: reg.narrator, confidence: 1, heading: false, paragraph: index });
      return;
    }
    quietParagraphs = 0;

    // First pass over the paragraph: a tag on any quote names the speaker of all of its quotes.
    let tagged: Mention | null = null;
    for (let i = 0; i < segs.length && !tagged; i++) {
      if (segs[i].kind !== "narration") continue;
      if (segs[i - 1]?.kind === "quote") tagged = tagAfterQuote(segs[i].text);
      if (!tagged && segs[i + 1]?.kind === "quote") tagged = tagBeforeQuote(segs[i].text);
    }
    if (tagged?.type === "name" && !isName(reg.cleanName(tagged.name))) tagged = null;
    // Next best: the subject of an action sentence beside the quote.
    let beat: Mention | null = null;
    if (!tagged) {
      for (let i = 0; i < segs.length && !beat; i++) {
        if (segs[i].kind !== "narration") continue;
        const ss = sentences(segs[i].text);
        const sentence = segs[i + 1]?.kind === "quote" ? ss[ss.length - 1] : segs[i - 1]?.kind === "quote" ? ss[0] : undefined;
        if (sentence) beat = beatSubject(sentence, isName);
      }
    }

    // The narration inside this paragraph can change who is in the scene.
    for (const s of segs) if (s.kind === "narration") for (const sentence of sentences(s.text)) learnGender(sentence);
    const beforeFirstQuote = segs[0].kind === "narration" ? segs[0] : null;
    // "Tobias looked at him. 'I knew a Crane,' he whispered": the pronoun means the sentence's subject.
    if (beforeFirstQuote) for (const s of sentences(beforeFirstQuote.text)) learnFromNarration(s);

    const quoteText = segs.filter((s) => s.kind === "quote").map((s) => s.text).join(" ");
    const voc = [...new Set(segs.filter((s) => s.kind === "quote").flatMap((s) => vocatives(s.text)))];
    // Nobody calls themselves by name, so "I must go, Basil," he said is not Basil.
    const addressed = voc.map((v) => reg.find(v)).filter((e): e is Entity => Boolean(e));

    let speaker: Entity | null = null;
    let confidence = 0.4;
    if (tagged) {
      const mention = tagged as Mention;
      if (mention.type === "first" && firstPerson) speaker = reg.narrator;
      else if (mention.type === "pron" && !beforeFirstQuote && previousSpeaker && previousSpeaker !== reg.narrator && previousSpeaker.gender === mention.gender && !addressed.includes(previousSpeaker)) speaker = previousSpeaker;
      else if (mention.type !== "first") speaker = reg.resolve(mention, [...(beforeFirstQuote ? [] : [lastSpeaker]), ...addressed]);
      confidence = 1;
    } else if (beat) {
      const mention = beat as Mention;
      if (mention.type === "first") {
        if (firstPerson) speaker = reg.narrator;
      } else speaker = reg.resolve(mention, addressed);
      confidence = 0.8;
    }
    if (!speaker) {
      speaker = byConversation(voc, reg, lastSpeaker, previousSpeaker);
      confidence = speaker ? 0.5 : 0.2;
    }
    if (!speaker) {
      speaker = reg.recent[reg.recent.length - 1] ?? reg.narrator;
      confidence = 0.2;
    }

    for (const v of voc) {
      if (!KIN_VOCATIVES.has(v.toLowerCase()) && isName(v)) speaker.addressed.add(reg.named(v).id);
    }
    const namedInQuote = quoteText.match(new RegExp(`\\b(his|her)\\s+name\\s+is\\s+(${NAME})`, "u"));
    if (namedInQuote) reg.nameUnnamed(namedInQuote[2], namedInQuote[1] === "his" ? "male" : "female");
    const selfNamed = quoteText.match(new RegExp(`\\b(?:my name is|call me|i am|i'm)\\s+((?:${TITLES})\\.?\\s+${NAME_WORD}|${NAME_WORD})`, "iu"));
    if (selfNamed && !speaker.named && isName(selfNamed[1])) reg.nameUnnamed(selfNamed[1], speaker.gender);

    const first = drafts.length;
    for (const s of segs) drafts.push({ seg: s, entity: s.kind === "quote" ? speaker : reg.narrator, confidence: s.kind === "quote" ? confidence : 1, heading: false, paragraph: index });
    turns.push({ at: index, speaker, known: confidence >= 0.8 || voc.length > 0, lines: drafts.slice(first).filter((d) => d.seg.kind === "quote") });
    reg.touch(speaker);
    if (lastSpeaker !== speaker) {
      previousSpeaker = lastSpeaker;
      lastSpeaker = speaker;
    }
    speaker.lastSpoke = drafts.length;
    for (const s of segs.slice(segs.findIndex((x) => x.kind === "quote"))) {
      if (s.kind === "narration") for (const sentence of sentences(s.text).slice(1)) learnFromNarration(sentence);
    }
    if (segs[segs.length - 1].kind === "narration") reg.touch(speaker);
  });

  settleRuns(turns, reg.narrator);
  return finish(drafts);
}

/** One paragraph of speech. */
interface Turn {
  at: number;
  speaker: Entity;
  known: boolean;
  lines: Draft[];
}

/**
 * Two people usually take turns, so a tag settles the untagged lines before it as well as after it.
 * A run is changed only when the tags at both ends agree with strict turn-taking.
 */
function settleRuns(turns: Turn[], narrator: Entity): void {
  const joined = (i: number) => i > 0 && i < turns.length && turns[i].at - turns[i - 1].at <= 2;
  for (let start = 0; start < turns.length; start++) {
    if (turns[start].known) continue;
    let end = start;
    while (joined(end + 1) && !turns[end + 1].known) end++;
    const before = joined(start) ? turns[start - 1].speaker : null;
    const after = joined(end + 1) ? turns[end + 1].speaker : null;
    const length = end - start + 1;
    if (after) {
      let other: Entity | null = null;
      if (before && before !== after && length % 2 === 0) other = before;
      else if (!before || (before === after && length % 2 === 1)) {
        // The other person in the talk: whoever else is tagged nearest.
        for (let d = 2; d <= 8 && !other; d++) {
          const later = turns[end + d];
          if (later?.known && later.at - turns[end].at <= SCENE && later.speaker !== after) other = later.speaker;
          const earlier = turns[start - d];
          if (before && !other && earlier?.known && turns[start].at - earlier.at <= SCENE && earlier.speaker !== after) other = earlier.speaker;
        }
      }
      if (other && other !== narrator) {
        for (let i = end; i >= start; i--) {
          turns[i].speaker = (end - i) % 2 === 0 ? other : after;
          for (const d of turns[i].lines) [d.entity, d.confidence] = [turns[i].speaker, 0.6];
        }
      }
    }
    start = end;
  }
}

/** Reads the whole book once: the pronoun that follows a name in a sentence is usually theirs. */
function genderVotes(corpus: string): Map<string, Gender> {
  const votes = new Map<string, [number, number]>();
  const pattern = new RegExp(`([Tt]he\\s+${NAME_WORD}(?:\\s+${NAME_WORD})?|${NAME})\\s+\\p{Ll}[^.!?"“”]*?\\b(he|his|him|she|her)\\b`, "gu");
  for (const m of corpus.matchAll(pattern)) {
    if (!startsLikeName(m[1].split(/\s+/)) && !/^[Tt]he\s/.test(m[1])) continue;
    const key = stripHonorific(m[1].replace(/^the\s/, "The ")).join(" ");
    const v = votes.get(key) ?? [0, 0];
    if (/^(?:she|her)$/.test(m[2])) v[0]++;
    else v[1]++;
    votes.set(key, v);
  }
  const out = new Map<string, Gender>();
  for (const [key, [f, m]] of votes) {
    if (f + m >= 2 && Math.max(f, m) / (f + m) >= 0.7) out.set(key, f > m ? "female" : "male");
  }
  return out;
}

/** Who talks next when nothing in the text says: vocatives first, then turn-taking. */
function byConversation(voc: string[], reg: Registry, last: Entity | null, previous: Entity | null): Entity | null {
  const addressees = voc.map((v) => reg.find(v)).filter((e): e is Entity => Boolean(e));
  const kin = voc.some((v) => KIN_VOCATIVES.has(v.toLowerCase()));
  if (kin && last) {
    // "Father, wait": aimed at whoever just spoke, by someone they have been talking to.
    const spokenTo = reg.entities.find((e) => last.addressed.has(e.id) && e !== last);
    if (spokenTo) return spokenTo;
  }
  if (addressees.length) {
    const candidates = [previous, last].filter((e): e is Entity => Boolean(e) && !addressees.includes(e as Entity));
    if (candidates.length) return candidates[0];
    return [...reg.recent].reverse().find((e) => !addressees.includes(e) && e !== reg.narrator) ?? null;
  }
  return previous ?? (last ? [...reg.recent].reverse().find((e) => e !== last && e !== reg.narrator) ?? null : null);
}

function finish(drafts: Draft[]): Attribution {
  const counts = new Map<string, { gender: Gender; lines: number }>();
  const lines: ScriptLine[] = [];
  let firstPerson = false;
  for (const d of drafts) {
    const entity = d.entity as Entity;
    const speaker = entity.display;
    const isSpoken = d.seg.kind === "quote";
    if (isSpoken && speaker === NARRATOR) firstPerson = true;
    for (const text of splitLongLine(d.seg.text)) {
      lines.push({ text, speaker, isSpoken, confidence: d.confidence, role: d.heading ? "heading" : "story", paragraph: d.paragraph });
      const c = counts.get(speaker) ?? { gender: entity.gender, lines: 0 };
      c.lines++;
      c.gender = entity.gender;
      counts.set(speaker, c);
    }
  }
  const characters = [...counts].map(([name, c]) => ({ name, gender: c.gender, lines: c.lines })).sort((a, b) => b.lines - a.lines);
  return { lines, characters, firstPerson };
}

/** The speech model cuts off around 500 phonemes, so long paragraphs become several lines. */
export function splitLongLine(text: string, max = MAX_LINE_CHARS): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let current = "";
  const push = (piece: string) => {
    if (current && (current + " " + piece).length > max) {
      out.push(current);
      current = piece;
    } else current = current ? `${current} ${piece}` : piece;
  };
  for (const sentence of sentences(text)) {
    if (sentence.length <= max) {
      push(sentence);
      continue;
    }
    for (const clause of sentence.split(/(?<=[,;:—–])\s+/)) {
      if (clause.length <= max) {
        push(clause);
        continue;
      }
      const words = clause.split(/\s+/);
      let chunk = "";
      for (const w of words) {
        if ((chunk + " " + w).length > max) {
          push(chunk);
          chunk = w;
        } else chunk = chunk ? `${chunk} ${w}` : w;
      }
      if (chunk) push(chunk);
    }
  }
  if (current) out.push(current);
  return out;
}
