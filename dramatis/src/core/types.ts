// Shared shapes for the server, the browser engine and the web app.

export type Gender = "female" | "male" | "unknown";

export interface EstimatedWord {
  text: string;
  atMs: number;
}

export interface TimedWord {
  text: string;
  startMs: number;
  endMs: number;
}

/** One line of the script. Each line is one audio segment, so a line's duration is its segment's. */
export interface Line {
  seq: number;
  chapter: number;
  line: number;
  text: string;
  character: string;
  isSpoken: boolean;
  voiced: boolean;
  role: "story" | "heading";
  startMs: number;
  durationMs: number;
  ready: boolean;
  estimatedWords: EstimatedWord[];
  /** Relative to the start of the line, present once the line has been rendered. */
  words?: TimedWord[];
}

export interface ChapterInfo {
  number: number;
  title: string;
  words: number;
}

export interface CastMember {
  name: string;
  voice: string;
  gender: Gender;
  lines: number;
  color: number;
}

export type BookStatus = "generating" | "ready" | "failed";

export interface Book {
  id: string;
  owner: string;
  title: string;
  author: string;
  source: string;
  createdAt: number;
  status: BookStatus;
  error?: string;
  analyzer: "rules" | "llm";
  words: number;
  chapters: ChapterInfo[];
  cast: CastMember[];
  totalLines: number;
  readyLines: number;
}

export interface Progress {
  chapter: number;
  /** Position inside the chapter. */
  positionMs: number;
  lastVoice: string;
  updatedAt: number;
}

export interface LibraryEntry extends Book {
  relation: "yours" | "shared";
  progress: Progress | null;
  durationMs: number;
}

export interface Transcript {
  lines: Line[];
  timingVersion: string;
}

/** Text taken from a file, a link or the paste box, before any speakers are found. */
export interface ParsedBook {
  title: string;
  author: string;
  source: string;
  chapters: { title: string; paragraphs: string[] }[];
}

/** What one speech model call returns once it is ready to store. */
export interface RenderedLine {
  mp3: Uint8Array;
  durationMs: number;
  words: TimedWord[];
}
