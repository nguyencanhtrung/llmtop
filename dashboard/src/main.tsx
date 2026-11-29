import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { readLanguage, readStyle, readTheme, store } from "./shell/preferences.ts";
import "./styles.css";
import "./styles/tokens.css";
import "./styles/fonts.css";
import "./styles/shell.css";
import "./styles/console.css";
import "./styles/donut.css";
import { installTip } from "./tip.ts";

const { documentElement } = document;
documentElement.lang = readLanguage();
documentElement.dataset.style = readStyle(store.get("llmtop.style"));
documentElement.dataset.theme = readTheme();

installTip(document.getElementById("tip")!);
createRoot(document.getElementById("root")!).render(<App />);
