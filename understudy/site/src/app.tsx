// The dashboard as `understudy run` serves it, with the simulators running in this page.
import "@fontsource-variable/schibsted-grotesk";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { start } from "./hub.ts";
import { App } from "../../web/src/App.tsx";
import "../../web/src/styles.css";
import "./app.css";

await start();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <header className="hosted">
      <a href="/">understudy</a> is running 20 simulators in this tab. Your own code can't reach a tab, so <a href="/#run">run it on your machine</a> for that. Kalshi, Modal and Word are only there.
    </header>
    <App />
  </StrictMode>,
);
