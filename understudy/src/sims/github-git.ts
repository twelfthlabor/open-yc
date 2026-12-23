// The small part of git the GitHub simulator needs: blob hashes, line diffs and three-way merges.
import { createHash } from "node:crypto";

/** The id git gives this content (`git hash-object`). */
export const blobSha = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

export const isBinary = (bytes: Buffer) => bytes.subarray(0, 8000).includes(0);

const NO_NEWLINE = "\n\\ No newline at end of file";

/** Lines without their newline. A last line that lacks one is marked, so it differs from one that has it. */
function lines(text: string): string[] {
  if (!text) return [];
  const out = text.split("\n");
  if (out.at(-1) === "") out.pop();
  else out[out.length - 1] += NO_NEWLINE;
  return out;
}

const unlines = (ls: string[]) => ls.map((l) => (l.endsWith(NO_NEWLINE) ? l.slice(0, -NO_NEWLINE.length) : `${l}\n`)).join("");

/** Replace lines [start, end) of the old text with `lines`. */
type Edit = { start: number; end: number; lines: string[] };

function edits(a: string[], b: string[]): Edit[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let post = 0;
  while (post < a.length - pre && post < b.length - pre && a[a.length - 1 - post] === b[b.length - 1 - post]) post++;
  const x = a.slice(pre, a.length - post);
  const y = b.slice(pre, b.length - post);
  if (!x.length && !y.length) return [];
  // shortcut: longest common subsequence in a full table; past 4M cells the changed middle counts
  // as one replaced block. Use Myers' algorithm if big files need fine diffs.
  if (x.length * y.length > 4_000_000) return [{ start: pre, end: pre + x.length, lines: y }];
  const w = y.length + 1;
  const t = new Uint32Array((x.length + 1) * w);
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
  const out: Edit[] = [];
  for (let i = 0, j = 0; i < x.length || j < y.length; ) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      i++;
      j++;
      continue;
    }
    const e: Edit = { start: pre + i, end: pre + i, lines: [] };
    while ((i < x.length || j < y.length) && !(i < x.length && j < y.length && x[i] === y[j])) {
      if (j >= y.length || (i < x.length && t[(i + 1) * w + j] >= t[i * w + j + 1])) {
        i++;
        e.end++;
      } else e.lines.push(y[j++]);
    }
    out.push(e);
  }
  return out;
}

/** A unified diff's hunks with three lines of context, as in GitHub's `patch` field. */
export function patchOf(before: string, after: string) {
  const a = lines(before);
  const all = edits(a, lines(after));
  const hunks: Edit[][] = [];
  for (const e of all) {
    const last = hunks.at(-1);
    if (last && e.start - last.at(-1)!.end <= 6) last.push(e);
    else hunks.push([e]);
  }
  let shift = 0; // how far the new text has moved from the old one so far
  const text = hunks.map((h) => {
    const from = Math.max(0, h[0].start - 3);
    const to = Math.min(a.length, h.at(-1)!.end + 3);
    const body: string[] = [];
    let at = from;
    let grown = 0;
    for (const e of h) {
      body.push(...a.slice(at, e.start).map((l) => ` ${l}`), ...a.slice(e.start, e.end).map((l) => `-${l}`), ...e.lines.map((l) => `+${l}`));
      at = e.end;
      grown += e.lines.length - (e.end - e.start);
    }
    body.push(...a.slice(at, to).map((l) => ` ${l}`));
    const size = to - from;
    const range = (start: number, n: number) => `${n ? start + 1 : start}${n === 1 ? "" : `,${n}`}`;
    const head = `@@ -${range(from, size)} +${range(from + shift, size + grown)} @@`;
    shift += grown;
    return [head, ...body].join("\n");
  });
  return { additions: all.reduce((n, e) => n + e.lines.length, 0), deletions: all.reduce((n, e) => n + e.end - e.start, 0), patch: text.join("\n") };
}

/** Both sides' edits applied to their common base, or undefined when they touch the same or adjoining lines. */
export function applyMerge(base: string, ours: string, theirs: string): string | undefined {
  const b = lines(base);
  const mine = edits(b, lines(ours));
  const all = [...mine];
  for (const e of edits(b, lines(theirs))) {
    if (mine.some((m) => m.start === e.start && m.end === e.end && m.lines.join("\n") === e.lines.join("\n"))) continue;
    if (mine.some((m) => e.start <= m.end && m.start <= e.end)) return undefined;
    all.push(e);
  }
  all.sort((x, y) => y.start - x.start);
  for (const e of all) b.splice(e.start, e.end - e.start, ...e.lines);
  return unlines(b);
}
