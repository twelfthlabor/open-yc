import { createRoot } from "react-dom/client";
import "@fontsource-variable/overpass/index.css";
import { App } from "./App.tsx";
import "./style.css";

createRoot(document.getElementById("root")!).render(<App />);
