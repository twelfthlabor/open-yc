// Renders the public-domain scenes on the landing page, so anyone can listen with nothing to download.
// Passages come straight from Project Gutenberg's text. Run with: npm run render:samples
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { analyze, publicCast, toTranscript } from "../src/core/library.ts";
import { parsePlainText } from "../src/core/ingest/text.ts";
import { kokoroRenderer } from "../src/server/kokoro.ts";

const SCENES = [
  {
    id: "sample-dracula",
    title: "Dracula",
    author: "Bram Stoker",
    source: "https://www.gutenberg.org/cache/epub/345/pg345.txt",
    from: "Within, stood a tall old man",
    words: 340,
  },
  {
    id: "sample-alice",
    title: "A Mad Tea-Party",
    author: "Lewis Carroll",
    source: "https://www.gutenberg.org/cache/epub/11/pg11.txt",
    from: "“Have some wine,” the March Hare said",
    words: 320,
  },
  {
    id: "sample-oz",
    title: "The Wonderful Wizard of Oz",
    author: "L. Frank Baum",
    source: "https://www.gutenberg.org/cache/epub/55/pg55.txt",
    from: "“Good day,” said the Scarecrow",
    words: 300,
  },
];

const out = join(import.meta.dirname, "../web/public/samples");
const renderer = kokoroRenderer(join(import.meta.dirname, "../.data/real"));
const index = [];
// This folder holds only what this script generates.
rmSync(out, { recursive: true, force: true });

for (const scene of SCENES) {
  const raw = (await (await fetch(scene.source)).text()).replace(/\r\n/g, "\n");
  const start = raw.indexOf(scene.from);
  if (start < 0) throw new Error(`Passage not found in ${scene.title}: ${scene.from}`);
  // Keep whole paragraphs up to the word budget.
  const paragraphs = raw.slice(start).split(/\n\s*\n/);
  const picked: string[] = [];
  let count = 0;
  for (const p of paragraphs) {
    picked.push(p);
    count += p.split(/\s+/).length;
    if (count >= scene.words) break;
  }
  // A passage can start mid-paragraph, so cut any leftover book furniture.
  const parsed = parsePlainText([scene.title, ...picked].join("\n\n"), scene.source, scene.title);
  const { book, lines } = analyze({ ...parsed, title: scene.title, author: scene.author }, "samples");
  const dir = join(out, scene.id);
  mkdirSync(dir, { recursive: true });
  for (const line of lines) {
    const member = book.cast.find((c) => c.name === line.character)!;
    const render = await renderer.render(line.text, member.voice, member.speed);
    writeFileSync(join(dir, `${String(line.seq).padStart(5, "0")}.mp3`), render.mp3);
    line.durationMs = render.durationMs;
    line.words = render.words;
    line.ready = true;
    process.stdout.write(".");
  }
  const durationMs = lines.reduce((n, l) => n + l.durationMs, 0);
  const entry = { ...book, id: scene.id, status: "ready", readyLines: lines.length, cast: publicCast(book.cast), relation: "shared", progress: null, durationMs };
  writeFileSync(join(dir, "book.json"), JSON.stringify(entry));
  writeFileSync(join(dir, "transcript.json"), JSON.stringify(toTranscript(lines)));
  index.push({ id: scene.id, title: scene.title, author: scene.author, cast: book.cast.map((c) => c.name), durationMs });
  console.log(`\n${scene.title}: ${lines.length} lines, ${(durationMs / 1000).toFixed(0)}s, cast: ${book.cast.map((c) => `${c.name} (${c.voice})`).join(", ")}`);
}
writeFileSync(join(out, "index.json"), JSON.stringify({ samples: index }));
