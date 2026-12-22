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
const only = process.argv[2];
let totalMatched = 0, totalRight = 0, totalQuotes = 0, confidentRight = 0, confident = 0;
const out: string[] = [];
for (const novel of readdirSync(root)) {
  if (only && novel !== only) continue;
  const dir = `${root}/${novel}`;
  if (!existsSync(`${dir}/novel_text.txt`)) continue;
  const quotes = parseCsv(readFileSync(`${dir}/quotation_info.csv`, "utf8")).slice(1);
  const chars = parseCsv(readFileSync(`${dir}/character_info.csv`, "utf8"));
  const h = chars[0];
  const nameCol = h.findIndex((c) => /main name/i.test(c));
  const aliasCol = h.findIndex((c) => /aliases/i.test(c));
  const aliases = new Map<string, Set<string>>();
  for (const r of chars.slice(1)) {
    const names = new Set<string>([norm(r[nameCol] ?? "")]);
    for (const m of (r[aliasCol] ?? "").matchAll(/'([^']+)'|"([^"]+)"/g)) names.add(norm(m[1] ?? m[2]));
    aliases.set(r[nameCol], names);
  }
  const gold = new Map<string, string>();
  for (const q of quotes) {
    const subs = [...(q[2] ?? "").matchAll(/'(.*?)'(?=[,\]])|"(.*?)"(?=[,\]])/gs)].map((m) => m[1] ?? m[2]);
    for (const sub of subs.length ? subs : [q[1]]) {
      const key = norm(sub.replaceAll(String.fromCharCode(92) + "n", " ")).slice(0, 50);
      if (key.length > 3) gold.set(key, q[4]);
    }
  }
  const paragraphs = toParagraphs(readFileSync(`${dir}/novel_text.txt`, "utf8"));
  const { lines } = attribute(paragraphs, { isHeading: isChapterHeading });
  let matched = 0, right = 0;
  const seen = new Set<string>();
  // A first-person narrator is one person, labeled Narrator here and by name in the corpus. Score the
  // label against whichever real person it is most often.
  const narratorVotes = new Map<string, number>();
  for (const l of lines) {
    if (!l.isSpoken || l.speaker !== "Narrator") continue;
    const s = gold.get(norm(l.text).slice(0, 50));
    if (s) narratorVotes.set(s, (narratorVotes.get(s) ?? 0) + 1);
  }
  const narratorIs = [...narratorVotes].sort((a, b) => b[1] - a[1])[0]?.[0];
  for (const l of lines) {
    if (!l.isSpoken) continue;
    const key = norm(l.text).slice(0, 50);
    if (key.length <= 3 || seen.has(key)) continue;
    const speaker = gold.get(key);
    if (!speaker) continue;
    seen.add(key);
    matched++;
    const names = aliases.get(speaker) ?? new Set([norm(speaker)]);
    const said = norm(l.speaker === "Narrator" && narratorIs ? narratorIs : l.speaker);
    const strip = (s: string) => s.replace(/^(mr|mrs|ms|miss|dr|old|young|sir|lady|lord|captain|colonel)\s+/, "");
    const ok = [...names].some((n) => n === said || strip(n) === strip(said) || n.split(" ").includes(strip(said)) || strip(said).split(" ").includes(n));
    if (ok) right++;
    else if (process.env.SHOW && l.confidence >= Number(process.env.SHOW)) console.log(`[${l.confidence}] got ${l.speaker} want ${speaker}: ${l.text.slice(0, 70)}`);
    if (l.confidence >= 0.8) { confident++; if (ok) confidentRight++; }
  }
  totalMatched += matched; totalRight += right; totalQuotes += quotes.length;
  out.push(`${novel.padEnd(30)} ${String(matched).padStart(5)} quotes  ${((100 * right) / Math.max(matched, 1)).toFixed(1)}%`);
}
console.log(out.join("\n"));
console.log(`\nALL  matched ${totalMatched} of ${totalQuotes} gold quotes, accuracy ${((100 * totalRight) / totalMatched).toFixed(1)}%`);
console.log(`Tagged or beat lines only: ${confident} lines, accuracy ${((100 * confidentRight) / confident).toFixed(1)}%`);
