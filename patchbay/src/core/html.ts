// Turns a page into data: its tables, or its text when it has none. Works the same in Node and browsers.
import { parseHTML } from "linkedom";
import { findTable } from "./shape.ts";
import type { Json, Table, TableShape } from "./types.ts";

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

export function parsePage(html: string): Document {
  return parseHTML(/<html|<body/i.test(html) ? html : `<html><body>${html}</body></html>`).document as unknown as Document;
}

/** The heading a person would read as the table's name. */
function nameOf(table: Element, position: number): string {
  const caption = clean(table.querySelector("caption")?.textContent);
  if (caption) return caption;
  for (let el: Element | null = table; el && el.tagName !== "BODY"; el = el.parentElement) {
    for (let before = el.previousElementSibling; before; before = before.previousElementSibling) {
      if (/^H[1-6]$/.test(before.tagName)) return clean(before.textContent);
    }
  }
  return `table ${position}`;
}

export function unique(labels: string[]): string[] {
  const seen = new Map<string, number>();
  return labels.map((label, i) => {
    const base = label || `column ${i + 1}`;
    const times = (seen.get(base) ?? 0) + 1;
    seen.set(base, times);
    return times > 1 ? `${base} ${times}` : base;
  });
}

function readTable(table: Element, position: number): (Table & { labels: string[] }) | null {
  const rows = Array.from(table.querySelectorAll("tr")).map((tr) => Array.from(tr.children).filter((c) => c.tagName === "TD" || c.tagName === "TH"));
  const filled = rows.filter((r) => r.length);
  if (!filled.length) return null;
  const name = nameOf(table, position);
  if (filled.every((r) => r.length === 2 && r[0].tagName === "TH" && r[1].tagName === "TD")) {
    const labels = unique(filled.map((r) => clean(r[0].textContent)));
    return { name, labels, details: Object.fromEntries(filled.map((r, i) => [labels[i], clean(r[1].textContent)])) };
  }
  // Tables without a heading row are nearly always page layout.
  const head = filled.find((r) => r.every((c) => c.tagName === "TH"));
  if (!head) return null;
  const labels = unique(head.map((c) => clean(c.textContent)));
  const data = filled.filter((r) => r !== head && r.some((c) => c.tagName === "TD") && r.length > 1 - Number(labels.length === 1));
  return { name, labels, rows: data.map((r) => Object.fromEntries(labels.map((label, i) => [label, clean(r[i]?.textContent)]))) };
}

export function readTables(doc: Document): (Table & { labels: string[] })[] {
  const tables = Array.from(doc.querySelectorAll("table")).filter((t) => !t.querySelector("table"));
  return tables.flatMap((t, i) => readTable(t, i + 1) ?? []);
}

const SKIP = new Set(["NAV", "FOOTER", "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "SELECT", "BUTTON"]);
const INLINE = new Set(["A", "ABBR", "B", "BDI", "CITE", "CODE", "DATA", "DEL", "EM", "I", "INS", "KBD", "LABEL", "MARK", "Q", "S", "SMALL", "SPAN", "STRONG", "SUB", "SUP", "TIME", "U", "VAR", "WBR"]);

/** The page's text, one line for each block, as a person would see it. */
export function readText(doc: Document): string[] {
  const lines: string[] = [""];
  const walk = (node: Node) => {
    if (node.nodeType === 3) lines[lines.length - 1] += node.textContent;
    const tag = node.nodeType === 1 ? (node as Element).tagName.toUpperCase() : "";
    if (!tag || SKIP.has(tag)) return;
    if (!INLINE.has(tag)) lines.push("");
    for (const child of Array.from(node.childNodes)) walk(child);
    if (!INLINE.has(tag)) lines.push("");
  };
  const root = doc.querySelector("main") ?? doc.querySelector("body");
  if (root) walk(root);
  return lines.map(clean).filter(Boolean);
}

export function pageData(doc: Document, wanted: TableShape[] | null): Json {
  const title = clean(doc.querySelector("title")?.textContent);
  if (!wanted) return { title, text: readText(doc) };
  const found = readTables(doc);
  const tables = wanted.flatMap((w) => findTable(w, found) ?? []).map(({ labels: _labels, ...table }) => table);
  return { title, tables: tables as unknown as Json };
}

export function hiddenField(doc: Document, name: string): string | null {
  return Array.from(doc.querySelectorAll("input")).find((i) => i.getAttribute("name") === name)?.getAttribute("value") ?? null;
}

export function metaContent(doc: Document, name: string): string | null {
  return Array.from(doc.querySelectorAll("meta")).find((m) => m.getAttribute("name") === name)?.getAttribute("content") ?? null;
}

export const asksForPassword = (html: string) => /<input[^>]+type\s*=\s*["']?password/i.test(html);
export const asksForCode = (html: string) => /<input[^>]+autocomplete\s*=\s*["']?one-time-code/i.test(html);
