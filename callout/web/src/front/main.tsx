import { createRoot } from "react-dom/client";
import "@fontsource-variable/overpass/index.css";
import { Front } from "./Front.tsx";
import "../style.css";
import "./front.css";

createRoot(document.getElementById("root")!).render(<Front />);
