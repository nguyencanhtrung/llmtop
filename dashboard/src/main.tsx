import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./styles.css";
import "./styles/tokens.css";
import "./styles/fonts.css";
import "./styles/shell.css";
import "./styles/console.css";
import "./styles/donut.css";
import { installTip } from "./tip.ts";

installTip(document.getElementById("tip")!);
createRoot(document.getElementById("root")!).render(<App />);
