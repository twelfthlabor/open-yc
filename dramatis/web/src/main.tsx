import "@fontsource-variable/anybody/wdth.css";
import "@fontsource-variable/newsreader/wght.css";
import "@fontsource-variable/newsreader/wght-italic.css";
import "./styles.css";
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { ServerBackend, type Backend } from "./backend/api.ts";
import { navigate } from "./format.ts";
import { Landing } from "./views/Landing.tsx";
import { Library } from "./views/Library.tsx";
import { Login } from "./views/Login.tsx";
import { Player } from "./views/Player.tsx";

declare const __HOSTED__: boolean;

function useLocation() {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const update = () => {
      setPath(location.pathname);
      window.scrollTo(0, 0);
    };
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);
  return path;
}

async function createBackend(): Promise<Backend> {
  if (!__HOSTED__) return new ServerBackend();
  const { HostedBackend } = await import("./backend/hosted.ts");
  return new HostedBackend();
}

function App() {
  const path = useLocation();
  const [backend, setBackend] = useState<Backend | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const [theme, setTheme] = useState(() => {
    try {
      return localStorage.getItem("dramatis.theme") ?? "";
    } catch {
      return "";
    }
  });
  useEffect(() => {
    void createBackend().then(async (created) => {
      // A first visit gets its session here, before pages make requests of their own. Otherwise
      // simultaneous requests would each start a different anonymous session.
      await created.me().then((m) => setEmail(m.email)).catch(() => {});
      setBackend(created);
    });
  }, []);
  useEffect(() => {
    if (backend) void backend.me().then((m) => setEmail(m.email)).catch(() => {});
  }, [backend, path]);
  useEffect(() => {
    if (theme) document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
    try {
      if (theme) localStorage.setItem("dramatis.theme", theme);
    } catch {
      /* Only a convenience. */
    }
  }, [theme]);
  const bookId = useMemo(() => path.match(/^\/f\/([\w-]+)$/)?.[1], [path]);

  const nextTheme = () => {
    const dark = theme ? theme === "dark" : !matchMedia("(prefers-color-scheme: light)").matches;
    setTheme(dark ? "light" : "dark");
  };

  return (
    <>
      {!bookId && (
        <header className="top">
          <a className="mark" href="/" onClick={navigate("/")}>dramatis</a>
          <nav>
            <a href="/library" onClick={navigate("/library")} aria-current={path === "/library" ? "page" : undefined}>Library</a>
            {backend?.mode === "server" && <a href="/login" onClick={navigate("/login")} aria-current={path === "/login" ? "page" : undefined}>{email ? "Account" : "Sign in"}</a>}
            <button type="button" className="text-link" onClick={nextTheme}>House lights</button>
          </nav>
        </header>
      )}
      {!backend ? null : bookId ? (
        <Player key={bookId} backend={backend} id={bookId} />
      ) : path === "/library" ? (
        <Library backend={backend} />
      ) : path === "/login" ? (
        <Login backend={backend} email={email} onSignOut={() => setEmail(null)} />
      ) : (
        <Landing backend={backend} />
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
