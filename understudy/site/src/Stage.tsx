// The dark stage: every API by name, and a light that swings to whichever one is being called.
import { useEffect, useRef } from "react";
import type { Line } from "./scene.ts";

// Slack, Stripe and GitHub, the three the scene calls, sit far apart so the light travels.
const CAST = ["Gmail", "Slack", "Google Drive", "Jira", "Notion", "Linear", "Airtable", "PayPal", "Okta", "Clerk", "Dropbox", "Stripe", "Shopify", "QuickBooks", "Anthropic", "PostHog", "Resend", "Lob", "GitHub", "Amazon S3", "Kalshi", "Modal", "Word"];
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export function Stage({ line }: { line?: Line }) {
  const box = useRef<HTMLDivElement>(null);
  const cone = useRef<SVGPathElement>(null);
  const pool = useRef<SVGEllipseElement>(null);
  const at = useRef<{ x: number; y: number; w: number }>(undefined);
  const lit = line?.who;

  useEffect(() => {
    let frame = 0;
    const aim = (jump = false) => {
      cancelAnimationFrame(frame);
      const stage = box.current!.getBoundingClientRect();
      const el = box.current!.querySelector(lit ? ".on" : "li")!.getBoundingClientRect();
      const to = { x: el.left - stage.left + el.width / 2, y: el.bottom - stage.top - 4, w: el.width / 2 + 26 };
      const step = () => {
        const a = at.current ?? to;
        const k = jump || still() ? 1 : 0.13;
        const p = { x: a.x + (to.x - a.x) * k, y: a.y + (to.y - a.y) * k, w: a.w + (to.w - a.w) * k };
        at.current = p;
        // The lamp hangs at the top of the page, a little right of centre.
        const lamp = stage.width * 0.62;
        const top = -box.current!.offsetTop;
        cone.current!.setAttribute("d", `M${lamp - 10} ${top} L${lamp + 10} ${top} L${p.x + p.w} ${p.y} L${p.x - p.w} ${p.y} Z`);
        pool.current!.setAttribute("cx", String(p.x));
        pool.current!.setAttribute("cy", String(p.y));
        pool.current!.setAttribute("rx", String(p.w));
        if (Math.abs(to.x - p.x) + Math.abs(to.y - p.y) > 0.5) frame = requestAnimationFrame(step);
      };
      step();
    };
    aim(!at.current);
    const settle = () => aim(true);
    const ro = new ResizeObserver(settle);
    ro.observe(box.current!);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, [lit]);

  return (
    <div className={line && !line.ok ? "cast refused" : "cast"} ref={box}>
      <svg aria-hidden="true">
        <defs>
          <linearGradient id="beam" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.05" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0.34" />
          </linearGradient>
        </defs>
        <path ref={cone} fill="url(#beam)" />
        <ellipse ref={pool} ry="13" fill="currentColor" opacity="0.4" />
      </svg>
      <ul aria-label="APIs understudy stands in for">
        {CAST.map((name) => (
          <li key={name} className={name.toLowerCase() === lit ? "on" : undefined}>
            {name}
          </li>
        ))}
      </ul>
    </div>
  );
}
