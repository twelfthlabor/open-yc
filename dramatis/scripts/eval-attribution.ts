// Scores speaker attribution on the Project Dialogism Novel Corpus, which has a named speaker for
// every quotation in 28 novels. The corpus has no license, so it is not in this repo:
//   git clone --depth 1 https://github.com/Priya22/project-dialogism-novel-corpus .corpus/pdnc
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { attribute } from "../src/core/cast/attribute.ts";
import { isChapterHeading, toParagraphs } from "../src/core/ingest/text.ts";

const root = ".corpus/pdnc/data";
if (!existsSync(root)) {
  console.error("Corpus not found. See the top of this file.");
  process.exit(1);
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (c !== "\r") cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const keyOf = (s: string) => norm(s).slice(0, 50);
const strip = (s: string) => s.replace(/^(mr|mrs|ms|miss|dr|old|young|little|sir|lady|lord|captain|colonel|madame|countess|reverend|rev|professor)\s+/, "");

interface Gold {
  speaker: string;
  /** How the book names the speaker: by name, by a pronoun or description, or not at all. */
  type: string;
  at: number;
}
const TYPES: Record<string, string> = { Explicit: "Named in a tag", Anaphoric: "Pronoun or description", Implicit: "No tag at all" };
const totals = new Map<string, [number, number]>();
const count = (key: string, ok: boolean) => {
  const t = totals.get(key) ?? [0, 0];
  totals.set(key, [t[0] + 1, t[1] + Number(ok)]);
};
const percent = (key: string) => {
  const [all, right] = totals.get(key) ?? [0, 0];
  return `${String(all).padStart(6)} lines  ${((100 * right) / Math.max(all, 1)).toFixed(1)}%`;
};

const only = process.argv[2];
readdirSync(root).forEach((novel, index) => {
  const dir = `${root}/${novel}`;
  if ((only && novel !== only) || !existsSync(`${dir}/novel_text.txt`)) return;
  // The rules were tuned by reading mistakes in the first half only, so the second shows how they do on new books.
  const half = index % 2 ? "Held-out novels" : "Tuning novels";
  const chars = parseCsv(readFileSync(`${dir}/character_info.csv`, "utf8"));
  const nameCol = chars[0].findIndex((c) => /main name/i.test(c));
  const aliasCol = chars[0].findIndex((c) => /aliases/i.test(c));
  const aliases = new Map<string, Set<string>>();
  for (const r of chars.slice(1)) {
    const names = new Set<string>([norm(r[nameCol] ?? "")]);
    for (const m of (r[aliasCol] ?? "").matchAll(/'([^']+)'|"([^"]+)"/g)) names.add(norm(m[1] ?? m[2]));
    aliases.set(r[nameCol], names);
  }
  const gold = new Map<string, Gold[]>();
  for (const q of parseCsv(readFileSync(`${dir}/quotation_info.csv`, "utf8")).slice(1)) {
    const subs = [...(q[2] ?? "").matchAll(/'(.*?)'(?=[,\]])|"(.*?)"(?=[,\]])/gs)].map((m) => m[1] ?? m[2]);
    const starts = [...(q[3] ?? "").matchAll(/\[(\d+)/g)].map((m) => Number(m[1]));
    (subs.length ? subs : [q[1]]).forEach((sub, i) => {
      const key = keyOf(sub.replaceAll(String.fromCharCode(92) + "n", " "));
      if (key.length > 3) gold.set(key, [...(gold.get(key) ?? []), { speaker: q[4], type: q[6], at: starts[i] ?? starts[0] ?? 0 }]);
    });
  }
  for (const found of gold.values()) found.sort((a, b) => a.at - b.at);

  const paragraphs = toParagraphs(readFileSync(`${dir}/novel_text.txt`, "utf8"));
  const spoken = attribute(paragraphs, { isHeading: isChapterHeading }).lines.filter((l) => l.isSpoken);
  const times = new Map<string, number>();
  for (const l of spoken) times.set(keyOf(l.text), (times.get(keyOf(l.text)) ?? 0) + 1);
  const seen = new Map<string, number>();
  const pairs = spoken.flatMap((line) => {
    const key = keyOf(line.text);
    const found = gold.get(key);
    if (!found) return [];
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    // "I know," is said by many people. The nth time here is the nth time in the corpus, if both have as many.
    if (found.length !== times.get(key) && new Set(found.map((g) => g.speaker)).size > 1) return [];
    const g = found[Math.min(nth, found.length - 1)];
    return [{ line, ...g }];
  });
  // A first-person narrator is one person, labeled Narrator here and by name in the corpus. Score the
  // label against whichever real person it is most often.
  const votes = new Map<string, number>();
  for (const p of pairs) if (p.line.speaker === "Narrator") votes.set(p.speaker, (votes.get(p.speaker) ?? 0) + 1);
  const narratorIs = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0];
  for (const { line, speaker, type } of pairs) {
    const names = aliases.get(speaker) ?? new Set([norm(speaker)]);
    const said = norm(line.speaker === "Narrator" && narratorIs ? narratorIs : line.speaker);
    const ok = [...names].some((n) => n === said || strip(n) === strip(said) || n.split(" ").includes(strip(said)) || strip(said).split(" ").includes(n));
    count(novel, ok);
    count("ALL", ok);
    count(half, ok);
    count(TYPES[type] ?? "Not marked", ok);
    count(`${half}: ${TYPES[type] ?? "Not marked"}`, ok);
    if (line.confidence >= 0.8) count("Marked confident here", ok);
    if (!ok && process.env.SHOW === (index % 2 ? "held" : "tuning")) console.log([novel, type, line.confidence, `got ${line.speaker}`, `want ${speaker}`, paragraphs[line.paragraph].slice(0, 300).replaceAll("\n", " ")].join(" | "));
  }
});
if (!process.env.SHOW) for (const key of totals.keys()) console.log(key.padEnd(44), percent(key));
