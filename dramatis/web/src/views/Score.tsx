// The Score: the chapter drawn as a conductor's score. Each character has a lane and each line is a mark
// in it, so you can see who speaks when, and press anywhere to go there.
import { useEffect, useMemo, useRef, useState } from "react";
import type { CastMember, Line } from "../../../src/core/types.ts";
import { formatTime } from "../format.ts";

const MAX_LANES = 5;

interface Props {
  lines: Line[];
  cast: CastMember[];
  positionMs: number;
  durationMs: number;
  speaker: string;
  onSeek: (ms: number) => void;
}

export function Score({ lines, cast, positionMs, durationMs, speaker, onSeek }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const lanes = useMemo(() => {
    const counts = new Map<string, number>();
    for (const l of lines) if (l.character !== "Narrator") counts.set(l.character, (counts.get(l.character) ?? 0) + l.durationMs);
    const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, MAX_LANES).map(([name]) => name);
    return [...top, ...(counts.size > MAX_LANES ? ["Others"] : []), "Narrator"];
  }, [lines]);
  const colorOf = useMemo(() => {
    const map = new Map(cast.map((c) => [c.name, c.color]));
    return (name: string) => map.get(name) ?? 7;
  }, [cast]);

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const draw = () => {
      const ratio = window.devicePixelRatio || 1;
      const { width, height } = el.getBoundingClientRect();
      if (!width) return;
      el.width = Math.round(width * ratio);
      el.height = Math.round(height * ratio);
      const ctx = el.getContext("2d");
      if (!ctx) return;
      ctx.scale(ratio, ratio);
      ctx.clearRect(0, 0, width, height);
      const styles = getComputedStyle(el);
      const laneHeight = height / lanes.length;
      const total = durationMs || 1;
      for (const line of lines) {
        const known = lanes.indexOf(line.character);
        const lane = known >= 0 ? known : lanes.indexOf("Others");
        if (lane < 0) continue;
        const x = (line.startMs / total) * width;
        const w = Math.max(1.5, (line.durationMs / total) * width - 0.5);
        ctx.globalAlpha = line.ready ? 1 : 0.28;
        ctx.fillStyle = styles.getPropertyValue(`--c${colorOf(line.character)}`).trim() || "#fff";
        const pad = laneHeight > 12 ? 2 : 1;
        ctx.fillRect(x, lane * laneHeight + pad, w, laneHeight - pad * 2);
      }
      ctx.globalAlpha = 1;
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(el);
    return () => observer.disconnect();
  }, [lines, lanes, durationMs, colorOf]);

  const msAt = (clientX: number) => {
    const box = canvas.current!.getBoundingClientRect();
    return (Math.max(0, Math.min(box.width, clientX - box.left)) / box.width) * durationMs;
  };
  const shown = drag ?? positionMs;
  const percent = durationMs ? Math.min(100, (shown / durationMs) * 100) : 0;
  const tip = hover ?? drag;

  return (
    <div className="score">
      <ol className="score-names" aria-hidden="true">
        {lanes.map((name) => (
          <li key={name} data-on={name === speaker || undefined} style={{ color: `var(--c${colorOf(name)})` }}>
            {name}
          </li>
        ))}
      </ol>
      <div
        className="score-track"
        role="slider"
        tabIndex={0}
        aria-label="Seek through the chapter"
        aria-valuemin={0}
        aria-valuemax={Math.round(durationMs / 1000)}
        aria-valuenow={Math.round(positionMs / 1000)}
        aria-valuetext={`${formatTime(positionMs)} of ${formatTime(durationMs)}, ${speaker}`}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag(msAt(e.clientX));
        }}
        onPointerMove={(e) => {
          setHover(msAt(e.clientX));
          if (drag !== null) setDrag(msAt(e.clientX));
        }}
        onPointerUp={(e) => {
          if (drag !== null) onSeek(msAt(e.clientX));
          setDrag(null);
        }}
        onPointerLeave={() => setHover(null)}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 30000 : 10000;
          if (e.key === "ArrowRight") onSeek(positionMs + step);
          else if (e.key === "ArrowLeft") onSeek(positionMs - step);
          else if (e.key === "Home") onSeek(0);
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <canvas ref={canvas} aria-hidden="true" />
        <div className="score-head" style={{ left: `${percent}%` }} />
        {tip !== null && durationMs > 0 && (
          <div className="score-tip" style={{ left: `${Math.min(96, Math.max(3, (tip / durationMs) * 100))}%` }}>
            {formatTime(tip)}
          </div>
        )}
      </div>
    </div>
  );
}
