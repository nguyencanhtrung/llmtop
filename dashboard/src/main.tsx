import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./styles/tokens.css";
import "./styles/fonts.css";
import "./styles.css";
import "./styles/shell.css";
import { installTip } from "./tip.ts";

installTip(document.getElementById("tip")!);
createRoot(document.getElementById("root")!).render(<App />);
