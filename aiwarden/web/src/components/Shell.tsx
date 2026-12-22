import { useEffect, useRef, useState, type ReactNode } from "react";
import { LogOut, Menu, Monitor, Moon, RefreshCw, Search, Sun } from "lucide-react";
import { clearFileReport, fileReportName } from "../lib/api";
import { ago } from "../lib/format";
import { go, href } from "../lib/router";
import { SEQUENCE_MS, shortcut } from "../lib/shortcuts";
import type { Fleet, Meta } from "../lib/types";
import { CommandMenu } from "./CommandMenu";
import { NAV } from "./nav";
import { OpenReportButton, useReportDrop } from "./OpenReport";
import { ShortcutHelp } from "./ShortcutHelp";

export type Theme = "system" | "light" | "dark";

export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#16213a" />
      <path d="M16 6l8 3v6.5c0 5-3.4 8.6-8 10.5-4.6-1.9-8-5.5-8-10.5V9z" fill="none" stroke="#9fb0ff" strokeWidth="2.2" strokeLinejoin="round" />
      <circle cx="16" cy="15.5" r="2.6" fill="#9fb0ff" />
    </svg>
  );
}

interface Props {
  current: string;
  fleet: Fleet | null;
  meta: Meta | null;
  stale?: boolean;
  theme: Theme;
  onTheme: (t: Theme) => void;
  onRefresh: () => void;
  onSignOut: () => void;
  children: ReactNode;
}

const NEXT: Record<Theme, Theme> = { system: "light", light: "dark", dark: "system" };
const THEME_ICON = { system: Monitor, light: Sun, dark: Moon };

export function Shell({ current, fleet, meta, stale, theme, onTheme, onRefresh, onSignOut, children }: Props) {
  const [palette, setPalette] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [help, setHelp] = useState(false);
  const pending = useRef({ key: "", at: 0 });
  const overlayOpen = palette || help;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((v) => !v);
        return;
      }
      if (overlayOpen || e.defaultPrevented) return;
      if (e.key === "/" && !/input|textarea|select/i.test((e.target as HTMLElement)?.tagName || "")) {
        e.preventDefault();
        setPalette(true);
        return;
      }
      const p = pending.current;
      const prev = p.key && Date.now() - p.at < SEQUENCE_MS ? p.key : "";
      const s = shortcut({ key: e.key, prev, target: e.target, mod: e.metaKey || e.ctrlKey || e.altKey });
      pending.current = s && "pending" in s ? { key: s.pending, at: Date.now() } : { key: "", at: 0 };
      if (!s) return;
      e.preventDefault();
      if ("go" in s) go(s.go);
      else if ("help" in s) setHelp(true);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [overlayOpen]);
  useEffect(() => setDrawer(false), [current]);
  const fileMode = meta?.mode === "file";
  const drop = useReportDrop(meta?.mode === "demo" || fileMode);

  const t = fleet?.totals;
  const serious = (t?.findings?.critical || 0) + (t?.findings?.high || 0);
  const counts: Record<string, { n: number; hot?: boolean } | undefined> = {
    findings: t ? { n: serious || fleet!.findings.length, hot: serious > 0 } : undefined,
    devices: t ? { n: t.devices || 0 } : undefined,
    mcp: t ? { n: t.mcp_servers || 0 } : undefined,
  };
  const ThemeIcon = THEME_ICON[theme];
  const canScan = !!meta?.rescan.available;
  const scanning = !!meta?.rescan.running;
  const newest = fleet?.devices.map((d) => d.received_at || "").sort().pop();
  const statusText = !fleet
    ? "Connecting"
    : stale
      ? `Offline, data from ${ago(fleet.generated_at)}`
      : scanning
        ? "Scanning this device…"
        : fileMode
          ? `Your report, from ${ago(newest)}`
          : meta?.mode === "local"
          ? `Scanned ${ago(meta.rescan.last || newest)}`
          : `Live · updated ${ago(fleet.generated_at)}`;
  const statusTitle = meta?.rescan.error
    ? `The last rescan failed: ${meta.rescan.error}`
    : fileMode
      ? "A report file opened in this tab; it was not uploaded"
      : meta?.mode === "local"
      ? "aiwarden rescans this device every few minutes; the refresh button rescans now"
      : "Refreshes every 30 seconds while this tab is open";
  let group = "";
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

  return (
    <div className={`shell${drawer ? " open" : ""}${drop.dragging ? " dropping" : ""}`}>
      <a className="sr-only" href="#main">
        Skip to content
      </a>
      {drawer && <div className="scrim" onClick={() => setDrawer(false)} />}
      <aside className="side" aria-label="Sidebar">
        <a className="brand" href={href("")}>
          <Logo />
          aiwarden
        </a>
        <button className="search-btn" type="button" onClick={() => setPalette(true)}>
          <Search size={15} />
          Search or ask
          <kbd>{isMac ? "⌘K" : "Ctrl K"}</kbd>
        </button>
        <nav className="nav" aria-label="Main">
          {NAV.map((n) => {
            const head = n.group !== group ? ((group = n.group), <div className="nav-group" key={`g-${n.group}`}>{n.group}</div>) : null;
            const c = counts[n.path];
            return (
              <div key={n.path} style={{ display: "contents" }}>
                {head}
                <a href={href(n.path)} aria-current={current === n.path ? "page" : undefined} title={`${n.label} (g then ${n.key})`}>
                  <n.icon size={16} strokeWidth={1.9} />
                  {n.label}
                  {c && c.n > 0 && <span className={`count${c.hot ? " hot" : ""}`}>{c.n}</span>}
                </a>
              </div>
            );
          })}
        </nav>
        <div className="side-foot">
          <div className={`status${stale ? " stale" : ""}${scanning ? " scanning" : ""}`} title={statusTitle} aria-live="polite">
            <span className="dot" key={fleet?.generated_at} />
            {statusText}
          </div>
          <div className="side-actions">
            <button
              className={`icon-btn${scanning ? " spinning" : ""}`}
              type="button"
              onClick={onRefresh}
              disabled={scanning}
              aria-label={canScan ? "Rescan this device" : "Refresh data"}
              title={canScan ? "Rescan this device" : "Refresh data"}
            >
              <RefreshCw size={15} />
            </button>
            <button className="icon-btn" type="button" onClick={() => onTheme(NEXT[theme])} aria-label={`Theme: ${theme}. Switch to ${NEXT[theme]}`} title={`Theme: ${theme}`}>
              <ThemeIcon size={15} />
            </button>
            {meta?.auth === "token" && meta.mode !== "demo" && (
              <button className="icon-btn" type="button" onClick={onSignOut} aria-label="Disconnect from collector" title="Disconnect">
                <LogOut size={15} />
              </button>
            )}
          </div>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <button className="icon-btn" type="button" aria-label="Open menu" onClick={() => setDrawer(true)}>
            <Menu size={18} />
          </button>
          <a className="brand" href={href("")}>
            <Logo size={20} />
            aiwarden
          </a>
          <button className="icon-btn" type="button" aria-label="Search or ask" onClick={() => setPalette(true)}>
            <Search size={17} />
          </button>
        </header>
        <main id="main" className="page" tabIndex={-1}>
          {meta?.mode === "demo" && (
            <div className="demo-note no-print">
              <span>
                Public demo with six made-up laptops. It is read-only; run <code>aiwarden serve --local</code> to see your own machine.{" "}
                <a href="https://github.com/twelfthlabor/open-yc/tree/main/aiwarden">Source on GitHub</a>
              </span>
              <OpenReportButton className="link-btn" />
            </div>
          )}
          {fileMode && (
            <div className="demo-note file-note no-print" role="status">
              <span>
                Showing <b>{fileReportName()}</b>, read in this tab. It was not uploaded and is gone when you close or reload the tab.
              </span>
              <button type="button" className="link-btn" onClick={clearFileReport}>
                Close report and return to the demo
              </button>
            </div>
          )}
          {drop.error && (
            <p className="error drop-error" role="alert">
              {drop.error}
            </p>
          )}
          {children}
        </main>
      </div>
      {drop.dragging && (
        <div className="drop-overlay" aria-hidden="true">
          <p>Drop your aiwarden report to open it in this tab</p>
        </div>
      )}
      <ShortcutHelp open={help} onClose={() => setHelp(false)} />
      <CommandMenu open={palette} onOpenChange={setPalette} fleet={fleet} onTheme={() => onTheme(NEXT[theme])} />
    </div>
  );
}
