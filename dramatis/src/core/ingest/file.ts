// epub, docx, pdf and txt to chapters.
import { strFromU8, unzipSync } from "fflate";
import type { ParsedBook } from "../types.ts";
import { countWords, InputError, MIN_TEXT_CHARS, parsePlainText, splitChapters } from "./text.ts";
import { firstHeading, htmlToParagraphs, parseDocument } from "./html.ts";

export const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_UNZIPPED_BYTES = 300 * 1024 * 1024;

export async function parseFile(name: string, bytes: Uint8Array): Promise<ParsedBook> {
  if (bytes.length > MAX_FILE_BYTES) throw new InputError("That file is over the 15 MB limit.");
  if (!bytes.length) throw new InputError("That file is empty.");
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const base = name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim() || "Untitled story";
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  const isPdf = bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
  if (ext === "epub") {
    if (!isZip) throw new InputError("That .epub file is damaged: it is not a zip archive.");
    return checked(parseEpub(bytes, base));
  }
  if (ext === "docx") {
    if (!isZip) throw new InputError("That .docx file is damaged: it is not a zip archive.");
    return checked(parseDocx(bytes, base));
  }
  if (ext === "pdf") {
    if (!isPdf) throw new InputError("That .pdf file is damaged: it has no PDF header.");
    return checked(await parsePdf(bytes, base));
  }
  if (ext === "txt" || ext === "md" || ext === "text") return parsePlainText(decodeText(bytes), `file:${name}`, base);
  throw new InputError("Use an epub, pdf, docx or txt file.");
}

function checked(book: ParsedBook): ParsedBook {
  const chars = book.chapters.flatMap((c) => c.paragraphs).join(" ").length;
  if (chars < MIN_TEXT_CHARS) throw new InputError(`Only ${chars} characters of text came out of that file. A scanned book has images instead of text, so it cannot be read.`);
  return book;
}

export function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

function unzipGuarded(bytes: Uint8Array, wanted: (name: string) => boolean): Record<string, Uint8Array> {
  let total = 0;
  try {
    return unzipSync(bytes, {
      filter: (f) => {
        total += f.originalSize;
        if (total > MAX_UNZIPPED_BYTES) throw new InputError("That file unpacks to more than 300 MB.");
        return wanted(f.name);
      },
    });
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("That file could not be unpacked. It may be damaged.");
  }
}

// ---- epub ----

function parseEpub(bytes: Uint8Array, fallbackTitle: string): ParsedBook {
  const files = unzipGuarded(bytes, (n) => /\.(?:xml|opf|x?html?)$/i.test(n));
  const container = files["META-INF/container.xml"];
  if (!container) throw new InputError("That epub has no container file, so its chapters cannot be found.");
  const opfPath = parseDocument(strFromU8(container)).querySelector("rootfile")?.getAttribute("full-path");
  const opfBytes = opfPath ? files[opfPath] : undefined;
  if (!opfPath || !opfBytes) throw new InputError("That epub has no package file, so its chapters cannot be found.");
  const opf = parseDocument(strFromU8(opfBytes));
  const dir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";
  const meta = (tag: string) => (opf.querySelector(tag)?.textContent ?? "").replace(/\s+/g, " ").trim();
  const manifest = new Map<string, string>();
  for (const item of Array.from(opf.querySelectorAll("item"))) {
    const id = item.getAttribute("id");
    const href = item.getAttribute("href");
    if (id && href) manifest.set(id, href);
  }
  const chapters: ParsedBook["chapters"] = [];
  for (const ref of Array.from(opf.querySelectorAll("itemref"))) {
    const href = manifest.get(ref.getAttribute("idref") ?? "");
    if (!href) continue;
    const raw = href.split("#")[0];
    const file = files[resolvePath(dir, safeDecode(raw))] ?? files[resolvePath(dir, raw)];
    if (!file) continue;
    const html = strFromU8(file);
    const paragraphs = htmlToParagraphs(html);
    const words = countWords(paragraphs.join(" "));
    if (words < 30) continue; // Cover, title page or a divider.
    if (/toc|contents|copyright|nav\./i.test(raw) && !/["“]/.test(paragraphs.join(" "))) continue;
    const heading = firstHeading(html);
    const title = heading && heading.length < 90 && paragraphs.includes(heading) ? heading : `Chapter ${chapters.length + 1}`;
    if (!paragraphs.includes(title)) paragraphs.unshift(title);
    chapters.push({ title, paragraphs });
  }
  if (!chapters.length) throw new InputError("No readable chapters were found in that epub.");
  return { title: meta("title") || meta("dc\\:title") || fallbackTitle, author: meta("creator") || meta("dc\\:creator"), source: "file:epub", chapters };
}

/** A file name can hold a bare percent sign, which is not valid encoding. */
function safeDecode(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

function resolvePath(dir: string, href: string): string {
  const parts: string[] = [];
  for (const part of (dir + href).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

// ---- docx ----

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (s: string) => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => XML_ENTITIES[e]).replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)));

function parseDocx(bytes: Uint8Array, fallbackTitle: string): ParsedBook {
  const files = unzipGuarded(bytes, (n) => n === "word/document.xml" || n === "docProps/core.xml");
  const doc = files["word/document.xml"];
  if (!doc) throw new InputError("That docx has no document body.");
  const xml = strFromU8(doc);
  const chapters: ParsedBook["chapters"] = [];
  const loose: string[] = [];
  let current: ParsedBook["chapters"][number] | null = null;
  for (const match of xml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)) {
    const p = match[0];
    const text = unescapeXml([...p.matchAll(/<w:t(?: [^>]*)?>([\s\S]*?)<\/w:t>|<w:(?:br|tab)\/>/g)].map((m) => m[1] ?? " ").join("")).trim();
    if (!text) continue;
    if (/<w:pStyle w:val="(?:Heading1|Heading2|Title)"/.test(p) && !/<w:pStyle w:val="Title"/.test(p)) {
      current = { title: text, paragraphs: [text] };
      chapters.push(current);
    } else if (current) current.paragraphs.push(text);
    else loose.push(text);
  }
  const core = files["docProps/core.xml"] ? strFromU8(files["docProps/core.xml"]) : "";
  const title = unescapeXml(core.match(/<dc:title>([^<]+)<\/dc:title>/)?.[1] ?? "") || fallbackTitle;
  const author = unescapeXml(core.match(/<dc:creator>([^<]+)<\/dc:creator>/)?.[1] ?? "");
  const all = chapters.length ? [...(loose.length ? [{ title: "Opening", paragraphs: loose }] : []), ...chapters] : splitChapters(loose);
  return { title, author, source: "file:docx", chapters: all };
}

// ---- pdf ----

interface PdfItem {
  str: string;
  transform: number[];
  hasEOL?: boolean;
  height?: number;
}

/** Rebuilds paragraphs from positioned text, dropping repeated page headers, footers and numbers. */
export function pdfPagesToParagraphs(pages: PdfItem[][]): string[] {
  const pageLines = pages.map((items) => {
    const byY = new Map<number, PdfItem[]>();
    for (const item of items) {
      if (!item.str.trim()) continue;
      const y = Math.round(item.transform[5]);
      byY.set(y, [...(byY.get(y) ?? []), item]);
    }
    return [...byY.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([y, parts]) => ({ y, x: Math.min(...parts.map((p) => p.transform[4])), text: parts.sort((a, b) => a.transform[4] - b.transform[4]).map((p) => p.str).join(" ").replace(/\s+/g, " ").trim() }));
  });
  const edgeCounts = new Map<string, number>();
  const key = (text: string) => text.replace(/\d+/g, "#").toLowerCase();
  for (const lines of pageLines) {
    for (const line of [lines[0], lines[lines.length - 1]]) {
      if (line) edgeCounts.set(key(line.text), (edgeCounts.get(key(line.text)) ?? 0) + 1);
    }
  }
  const repeated = (text: string) => pages.length >= 3 && (edgeCounts.get(key(text)) ?? 0) >= Math.max(3, pages.length * 0.4);
  const paragraphs: string[] = [];
  let buf = "";
  const flush = () => {
    if (buf.trim()) paragraphs.push(buf.trim());
    buf = "";
  };
  for (const lines of pageLines) {
    const kept = lines.filter((l, i) => !((i === 0 || i === lines.length - 1) && (repeated(l.text) || /^\d{1,4}$/.test(l.text))));
    const gaps = kept.slice(1).map((l, i) => kept[i].y - l.y).filter((g) => g > 0).sort((a, b) => a - b);
    const leading = gaps[Math.floor(gaps.length / 2)] ?? 14;
    const left = Math.min(...kept.map((l) => l.x));
    kept.forEach((line, i) => {
      const gap = i ? kept[i - 1].y - line.y : 0;
      const indented = line.x - left > 6;
      if (gap > leading * 1.4 || indented) flush();
      buf = buf.endsWith("-") && /^\p{Ll}/u.test(line.text) ? buf.slice(0, -1) + line.text : buf ? `${buf} ${line.text}` : line.text;
    });
    // A paragraph may continue on the next page: only close it at a sentence end.
    if (/[.!?"”’]$/.test(buf)) flush();
  }
  flush();
  return paragraphs;
}

async function parsePdf(bytes: Uint8Array, fallbackTitle: string): Promise<ParsedBook> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: bytes.slice(), useSystemFonts: true });
  let doc;
  try {
    doc = await task.promise;
  } catch {
    throw new InputError("That PDF could not be opened. It may be damaged or password protected.");
  }
  const pages: PdfItem[][] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    pages.push(content.items.filter((x) => "str" in x) as unknown as PdfItem[]);
  }
  const info = (await doc.getMetadata().catch(() => null))?.info as { Title?: string; Author?: string } | undefined;
  await task.destroy();
  return { title: info?.Title?.trim() || fallbackTitle, author: info?.Author?.trim() ?? "", source: "file:pdf", chapters: splitChapters(pdfPagesToParagraphs(pages)) };
}
