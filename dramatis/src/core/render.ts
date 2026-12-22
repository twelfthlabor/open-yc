// One line of text to one MP3 segment. Used by the Node server and by the browser's worker.
import { Mp3Encoder } from "@breezystack/lamejs";
import type { RenderedLine } from "./types.ts";
import { alignWords } from "./timing.ts";

export interface SpeechModel {
  generate(text: string, options: { voice: string; speed: number }): Promise<{ audio: Float32Array; sampling_rate: number }>;
}

export interface LineRenderer {
  render(text: string, voice: string, speed: number): Promise<RenderedLine>;
}

const BITRATE_KBPS = 64;
const SAMPLE_RATE = 24000;
const SILENT_LINE_SECONDS = 0.5;

/** What the speech model reads: markup and typing conventions become plain words and pauses. */
export function speakable(text: string): string {
  return text
    .replace(/[*_~`#]+/g, "")
    .replace(/\s*(?:--+|—|–)\s*/g, ", ")
    .replace(/\.{3,}|…/g, "...")
    .replace(/[,\s]+$/g, (m) => (m.includes(",") ? "." : ""))
    .replace(/\s+/g, " ")
    .trim();
}

export function encodeMp3(pcm: Float32Array, sampleRate: number): Uint8Array {
  const encoder = new Mp3Encoder(1, sampleRate, BITRATE_KBPS);
  const samples = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    samples[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const chunks: Uint8Array[] = [];
  const block = 1152 * 20;
  for (let i = 0; i < samples.length; i += block) {
    const out = encoder.encodeBuffer(samples.subarray(i, i + block));
    if (out.length) chunks.push(new Uint8Array(out));
  }
  const end = encoder.flush();
  if (end.length) chunks.push(new Uint8Array(end));
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return bytes;
}

export async function renderLine(model: SpeechModel, text: string, voice: string, speed: number): Promise<RenderedLine> {
  const spoken = speakable(text);
  if (!/\p{L}|\p{N}/u.test(spoken)) {
    // Scene breaks such as "* * *" become a short silence.
    const silence = new Float32Array(Math.round(SAMPLE_RATE * SILENT_LINE_SECONDS));
    return { mp3: encodeMp3(silence, SAMPLE_RATE), durationMs: SILENT_LINE_SECONDS * 1000, words: [] };
  }
  const { audio, sampling_rate } = await model.generate(spoken, { voice, speed });
  return { mp3: encodeMp3(audio, sampling_rate), durationMs: Math.round((audio.length / sampling_rate) * 1000), words: alignWords(text, audio, sampling_rate) };
}

/** Concatenated MP3 frames play as one file, so a whole chapter can be saved without re-encoding. */
export function joinSegments(segments: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(segments.reduce((n, s) => n + s.length, 0));
  let at = 0;
  for (const s of segments) {
    out.set(s, at);
    at += s.length;
  }
  return out;
}
