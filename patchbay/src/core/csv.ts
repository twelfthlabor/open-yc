// Reads a file of comma-separated values: a first line of column names, then rows.
import { unique } from "./html.ts";

export function readCsv(text: string): { labels: string[]; rows: Record<string, string>[] } {
  const first = text.slice(0, text.search(/[\r\n]|$/));
  const separator = [",", ";", "\t"].map((s) => [first.split(s).length, s] as const).reduce((a, b) => (b[0] > a[0] ? b : a))[1];
  const lines: string[][] = [[""]];
  let quoted = false;
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const c = text[i];
    const line = lines[lines.length - 1];
    if (quoted) {
      if (c !== '"') line[line.length - 1] += c;
      else if (text[i + 1] === '"') line[line.length - 1] += text[++i];
      else quoted = false;
    } else if (c === '"' && line[line.length - 1] === "") quoted = true;
    else if (c === separator) line.push("");
    else if (c === "\n") lines.push([""]);
    else if (c !== "\r") line[line.length - 1] += c;
  }
  const [head, ...rest] = lines.filter((l) => l.length > 1 || l[0] !== "");
  if (!head) return { labels: [], rows: [] };
  const labels = unique(head.map((l) => l.trim()));
  return { labels, rows: rest.map((l) => Object.fromEntries(labels.map((label, i) => [label, l[i] ?? ""]))) };
}
