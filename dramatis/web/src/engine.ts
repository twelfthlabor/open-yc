// Plays one chapter line by line through a single audio element, which keeps speed and pitch handling
// native and works on phones. Lines still generating make it wait; when they arrive, it carries on.
import type { Line } from "../../src/core/types.ts";

export type SegmentResolver = (line: Line) => Promise<string>;

export interface EngineState {
  playing: boolean;
  waiting: boolean;
  index: number;
  positionMs: number;
  durationMs: number;
  rate: number;
}

const RATES = [1, 1.25, 1.5, 1.75, 2, 0.75];

export class Engine {
  readonly audio = new Audio();
  lines: Line[] = [];
  private resolver: SegmentResolver = async () => "";
  private listeners = new Set<() => void>();
  private index = 0;
  private offsetMs = 0;
  private wantPlay = false;
  private waiting = false;
  private rate = 1;
  private frame = 0;
  private loadToken = 0;
  private preloaded = new Audio();
  state: EngineState = { playing: false, waiting: false, index: 0, positionMs: 0, durationMs: 0, rate: 1 };
  onChapterEnd: (() => void) | null = null;
  onNeedLine: ((line: Line) => void) | null = null;

  constructor() {
    this.audio.preload = "auto";
    this.preloaded.preload = "auto";
    this.audio.addEventListener("ended", () => this.advance());
    this.audio.addEventListener("error", () => {
      if (this.audio.getAttribute("src")) this.wait();
    });
    this.audio.addEventListener("pause", () => this.update());
    this.audio.addEventListener("play", () => this.update());
    this.audio.addEventListener("playing", () => {
      this.waiting = false;
      this.update();
    });
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private update() {
    const current = this.lines[this.index];
    const inLine = this.audio.getAttribute("src") ? this.audio.currentTime * 1000 : this.offsetMs;
    const last = this.lines[this.lines.length - 1];
    this.state = {
      playing: this.wantPlay,
      waiting: this.wantPlay && this.waiting,
      index: this.index,
      positionMs: current ? current.startMs + Math.min(inLine, current.durationMs) : 0,
      durationMs: last ? last.startMs + last.durationMs : 0,
      rate: this.rate,
    };
    for (const l of this.listeners) l();
  }

  private tick = () => {
    this.update();
    if (this.wantPlay) this.frame = requestAnimationFrame(this.tick);
  };

  load(lines: Line[], resolver: SegmentResolver, positionMs = 0) {
    this.resolver = resolver;
    this.lines = lines;
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.index = Math.max(0, this.indexAt(positionMs));
    const line = lines[this.index];
    this.offsetMs = line ? Math.max(0, positionMs - line.startMs) : 0;
    this.update();
  }

  /** New transcript from a poll: durations change as lines finish, and waiting lines may be ready. */
  refresh(lines: Line[]) {
    const seq = this.lines[this.index]?.seq;
    const wasWaiting = this.waiting;
    const hadSrc = Boolean(this.audio.getAttribute("src"));
    this.lines = lines;
    const found = lines.findIndex((l) => l.seq === seq);
    if (found >= 0) this.index = found;
    if (this.wantPlay && wasWaiting && !hadSrc && this.lines[this.index]?.ready) void this.startLine();
    else this.preloadNext();
    this.update();
  }

  private indexAt(ms: number): number {
    let low = 0;
    let high = this.lines.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.lines[mid].startMs <= ms) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  private wait() {
    this.waiting = true;
    this.audio.removeAttribute("src");
    const line = this.lines[this.index];
    if (line) this.onNeedLine?.(line);
    this.update();
  }

  private async startLine() {
    const line = this.lines[this.index];
    if (!line) return;
    if (!line.ready) {
      this.wait();
      return;
    }
    const token = ++this.loadToken;
    this.waiting = true;
    this.update();
    let url: string;
    try {
      url = await this.resolver(line);
    } catch {
      this.wait();
      return;
    }
    if (token !== this.loadToken) return;
    this.audio.src = url;
    this.audio.currentTime = this.offsetMs / 1000;
    this.offsetMs = 0;
    this.audio.playbackRate = this.rate;
    this.audio.preservesPitch = true;
    this.preloadNext();
    if (!this.wantPlay) return;
    try {
      await this.audio.play();
      this.waiting = false;
    } catch (error) {
      // The browser wants a tap first. Stop cleanly so the play button works.
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        this.wantPlay = false;
        this.waiting = false;
      }
    }
    this.update();
  }

  private preloadNext() {
    const next = this.lines[this.index + 1];
    if (!next?.ready) return;
    void this.resolver(next).then((url) => {
      if (this.preloaded.src !== url) this.preloaded.src = url;
    }).catch(() => {});
  }

  private advance() {
    if (this.index < this.lines.length - 1) {
      this.index++;
      this.offsetMs = 0;
      void this.startLine();
    } else {
      this.wantPlay = false;
      cancelAnimationFrame(this.frame);
      this.update();
      this.onChapterEnd?.();
    }
  }

  play() {
    if (this.wantPlay) return;
    this.wantPlay = true;
    this.frame = requestAnimationFrame(this.tick);
    if (this.audio.getAttribute("src")) void this.audio.play().catch(() => {});
    else void this.startLine();
    this.update();
  }

  pause() {
    this.wantPlay = false;
    cancelAnimationFrame(this.frame);
    this.loadToken++;
    this.audio.pause();
    this.waiting = false;
    this.update();
  }

  toggle() {
    if (this.wantPlay) this.pause();
    else this.play();
  }

  seekMs(ms: number) {
    const clamped = Math.max(0, Math.min(ms, Math.max(0, this.state.durationMs - 1)));
    const index = this.indexAt(clamped);
    const line = this.lines[index];
    if (!line) return;
    if (index === this.index && this.audio.getAttribute("src")) {
      this.audio.currentTime = (clamped - line.startMs) / 1000;
      this.update();
      return;
    }
    this.index = index;
    this.offsetMs = clamped - line.startMs;
    this.audio.pause();
    this.audio.removeAttribute("src");
    if (this.wantPlay) void this.startLine();
    else {
      if (!line.ready) this.onNeedLine?.(line);
      this.update();
    }
  }

  seekLine(seq: number) {
    const line = this.lines.find((l) => l.seq === seq);
    if (line) this.seekMs(line.startMs);
  }

  cycleRate() {
    this.rate = RATES[(RATES.indexOf(this.rate) + 1) % RATES.length];
    this.audio.playbackRate = this.rate;
    this.update();
  }

  destroy() {
    this.wantPlay = false;
    cancelAnimationFrame(this.frame);
    this.loadToken++;
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.listeners.clear();
  }
}
