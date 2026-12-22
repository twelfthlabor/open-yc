import { createRoot } from "react-dom/client";
import "@fontsource-variable/sofia-sans-semi-condensed/index.css";
import { App } from "./App.tsx";
import "./style.css";

createRoot(document.getElementById("root")!).render(<App />);
