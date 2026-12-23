// Word timing. Every line gets estimated words as soon as it exists. Once audio exists, words are
// aligned to the pauses actually heard in it.
import type { EstimatedWord, TimedWord } from "./types.ts";

const MS_PER_CHAR = 62;
const MIN_LINE_MS = 600;

export function estimateDurationMs(text: string): number {
  return Math.max(MIN_LINE_MS, Math.round(text.length * MS_PER_CHAR));
}

function syllables(word: string): number {
  const w = word.toLowerCase().replace(/[^a-z]/g, "");
  if (!w) return 1;
  return Math.max(1, (w.replace(/e$/, "").match(/[aeiouy]+/g) ?? []).length);
}

/** How long a word takes relative to others, counting the pause its punctuation asks for. */
function weight(word: string): number {
  let w = syllables(word) + word.length * 0.05;
  if (/[.!?…]["'”’)]*$/.test(word)) w += 1.4;
  else if (/[,;:—–-]["'”’)]*$/.test(word)) w += 0.7;
  return w;
}

export function estimateWords(text: string, startMs: number, durationMs: number): EstimatedWord[] {
  const words = text.split(/\s+/).filter(Boolean);
  const total = words.reduce((s, w) => s + weight(w), 0) || 1;
  let at = 0;
  return words.map((w) => {
    const item = { text: w, atMs: Math.round(startMs + (at / total) * durationMs) };
    at += weight(w);
    return item;
  });
}

const FRAME_MS = 15;

interface Gap {
  startMs: number;
  endMs: number;
}

function findGaps(pcm: Float32Array, sampleRate: number): { gaps: Gap[]; speechStart: number; speechEnd: number } {
  const size = Math.max(1, Math.round((sampleRate * FRAME_MS) / 1000));
  const energies: number[] = [];
  for (let i = 0; i < pcm.length; i += size) {
    let sum = 0;
    const end = Math.min(pcm.length, i + size);
    for (let j = i; j < end; j++) sum += pcm[j] * pcm[j];
    energies.push(Math.sqrt(sum / (end - i)));
  }
  const peak = energies.reduce((m, e) => Math.max(m, e), 0);
  const threshold = peak * 0.06;
  const voiced = energies.map((e) => e > threshold);
  const first = voiced.indexOf(true);
  const last = voiced.lastIndexOf(true);
  if (first < 0) return { gaps: [], speechStart: 0, speechEnd: (pcm.length / sampleRate) * 1000 };
  const gaps: Gap[] = [];
  let i = first;
  while (i <= last) {
    if (voiced[i]) {
      i++;
      continue;
    }
    const begin = i;
    while (i <= last && !voiced[i]) i++;
    if ((i - begin) * FRAME_MS >= 75) gaps.push({ startMs: begin * FRAME_MS, endMs: i * FRAME_MS });
  }
  return { gaps, speechStart: first * FRAME_MS, speechEnd: (last + 1) * FRAME_MS };
}

/**
 * Matches punctuation in the text to silences in the audio, then spreads words between those anchors
 * by syllable weight. Times are relative to the line.
 */
export function alignWords(text: string, pcm: Float32Array, sampleRate: number): TimedWord[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const { gaps, speechStart, speechEnd } = findGaps(pcm, sampleRate);
  const span = Math.max(1, speechEnd - speechStart);
  const weights = words.map(weight);
  const total = weights.reduce((a, b) => a + b, 0);
  type Anchor = { word: number; endMs: number; nextStartMs: number };
  const anchors: Anchor[] = [];
  const available = [...gaps];
  let cum = 0;
  words.forEach((word, i) => {
    cum += weights[i];
    if (i === words.length - 1 || !/[.,!?;:…—–-]["'”’)]*$/.test(word)) return;
    const expected = speechStart + (cum / total) * span;
    let best = -1;
    let bestDistance = span * 0.3;
    available.forEach((g, k) => {
      const distance = Math.abs((g.startMs + g.endMs) / 2 - expected);
      if (distance < bestDistance) {
        best = k;
        bestDistance = distance;
      }
    });
    if (best >= 0) {
      const gap = available[best];
      anchors.push({ word: i, endMs: gap.startMs, nextStartMs: gap.endMs });
      available.splice(0, best + 1);
    }
  });
  const out: TimedWord[] = [];
  let from = 0;
  let fromMs = speechStart;
  for (const anchor of [...anchors, { word: words.length - 1, endMs: speechEnd, nextStartMs: speechEnd }]) {
    const slice = weights.slice(from, anchor.word + 1);
    const sum = slice.reduce((a, b) => a + b, 0) || 1;
    const length = Math.max(0, anchor.endMs - fromMs);
    let t = fromMs;
    for (let k = from; k <= anchor.word; k++) {
      const d = (weights[k] / sum) * length;
      out.push({ text: words[k], startMs: Math.round(t), endMs: Math.round(t + d) });
      t += d;
    }
    from = anchor.word + 1;
    fromMs = anchor.nextStartMs;
  }
  return out;
}
