// Plain text to chapters. Also used by the file and link importers once they have text.
import type { ParsedBook } from "../types.ts";

export const MIN_TEXT_CHARS = 200;

export class InputError extends Error {}

export function normalizeText(raw: string): string {
  return raw
    .replace(/^﻿/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[   ]/g, " ")
    .replace(/[​-‍⁠]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .trim();
}

/**
 * Text with blank lines between paragraphs keeps them as the breaks and unwraps the rest. Text with
 * no blank lines at all (pasted from many sites) treats each line as a paragraph.
 */
export function toParagraphs(raw: string): string[] {
  const text = normalizeText(raw);
  if (!text) return [];
  const parts = /\n\s*\n/.test(text) ? text.split(/\n\s*\n+/).map((p) => unwrap(p)) : text.split("\n");
  return parts.map((p) => p.trim()).filter(Boolean);
}

function unwrap(paragraph: string): string {
  return paragraph.replace(/(\w)-\n(\p{Ll})/gu, "$1$2").replace(/\n/g, " ");
}

const WORD_NUMBER = "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred";
const NUMBER = `\\d+|[ivxlcdm]+|(?:${WORD_NUMBER})(?:[- ](?:${WORD_NUMBER}))*`;
const HEADING = new RegExp(
  `^(?:(?:chapter|chap\\.?|book|part|volume|canto|act|scene|letter|stave)\\s+(?:${NUMBER})\\b.*|prologue\\b.*|epilogue\\b.*|interlude\\b.*|introduction|preface|foreword|afterword)$`,
  "i",
);
const BARE_ROMAN = /^(?=[IVXLCDM])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})\.?$/;
const BARE_NUMBER = /^\d{1,4}\.?$/;

export function isChapterHeading(paragraph: string): boolean {
  if (paragraph.length > 90 || /["“”]/.test(paragraph)) return false;
  return HEADING.test(paragraph) || BARE_ROMAN.test(paragraph) || BARE_NUMBER.test(paragraph);
}

/** A short first line with no ending punctuation and no quotes reads as the story's title. */
function looksLikeTitle(paragraph: string): boolean {
  if (paragraph.length > 90 || paragraph.split(/\s+/).length > 14) return false;
  if (/[.,;:!?…"“”]$/.test(paragraph) || /["“”]/.test(paragraph)) return false;
  return /^\p{Lu}/u.test(paragraph);
}

export function splitChapters(paragraphs: string[]): ParsedBook["chapters"] {
  const chapters: ParsedBook["chapters"] = [];
  let current: ParsedBook["chapters"][number] | null = null;
  for (const p of paragraphs) {
    if (isChapterHeading(p)) {
      current = { title: p.replace(/\.$/, ""), paragraphs: [p] };
      chapters.push(current);
      continue;
    }
    if (!current) {
      current = { title: "Opening", paragraphs: [] };
      chapters.push(current);
    }
    current.paragraphs.push(p);
  }
  const withBody = mergeEmptyHeadings(chapters);
  if (withBody.length === 1 && !isChapterHeading(withBody[0].paragraphs[0] ?? "")) withBody[0].title = "Chapter 1";
  return withBody;
}

/** A contents page lists headings with nothing under them. Those are not chapters. */
function mergeEmptyHeadings(chapters: ParsedBook["chapters"]): ParsedBook["chapters"] {
  const kept = chapters.filter((c) => c.paragraphs.length > 1 || c.title === "Opening");
  return kept.length ? kept : chapters;
}

export function parsePlainText(raw: string, source: string, fallbackTitle = "Untitled story"): ParsedBook {
  const paragraphs = toParagraphs(raw);
  const chars = paragraphs.join(" ").length;
  if (chars < MIN_TEXT_CHARS) throw new InputError(`Add at least ${MIN_TEXT_CHARS} characters of story. This has ${chars}.`);
  const title = paragraphs[0] && looksLikeTitle(paragraphs[0]) && !isChapterHeading(paragraphs[0]) ? paragraphs[0] : fallbackTitle;
  return { title, author: "", source, chapters: splitChapters(paragraphs) };
}

export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}
