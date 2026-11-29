import { useEffect } from "react";
import { VIEWS } from "../state.ts";

type Action = () => void;
type Shortcuts = {
  enabled: boolean;
  modalOpen: boolean;
  palette: Action;
  help: Action;
  refresh: Action;
  settings: Action;
  theme: Action;
  language: Action;
  view: (id: typeof VIEWS[number]) => void;
  removeFilter: Action;
};

export function useShortcuts(options: Shortcuts) {
  useEffect(() => {
    if (!options.enabled) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || options.modalOpen) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.closest("dialog[open]")) return;
      const bar = target.closest(".console-filter-bar");
      const editing = target.isContentEditable || !!target.closest("input, textarea, select, [role='textbox']");
      const key = event.key.toLowerCase();
      const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
      let action: Action | undefined;
      if (plain && key === "backspace" && target instanceof HTMLInputElement && !target.value && bar) {
        action = options.removeFilter;
      } else if (!editing) {
        if (key === "k" && (event.metaKey || event.ctrlKey) && !event.altKey) {
          action = options.palette;
        } else if (plain) {
          const view = /^[1-7]$/.test(key) && VIEWS[Number(key) - 1];
          if (view) action = () => options.view(view);
          else if (key === "/") action = () => {
            const control = [...document.querySelectorAll<HTMLElement>("[data-dashboard-search]")]
              .find((element) => element.getClientRects().length);
            if (!control) return options.palette();
            control.focus();
            if (control instanceof HTMLButtonElement) control.click();
          };
          else if (key === "?" || key === "f1") action = options.help;
          else if (key === "r") action = options.refresh;
          else if (key === "s") action = options.settings;
          else if (key === "t") action = options.theme;
          else if (key === "l") action = options.language;
          else if (key === "backspace" && bar) action = options.removeFilter;
          else if (key === "arrowdown" && target instanceof HTMLButtonElement
            && target.matches('.console-segment > .pick[aria-expanded="false"]')) action = () => target.click();
          else if ((key === "arrowleft" || key === "arrowright") && bar) {
            const nodes = [...bar.querySelectorAll<HTMLButtonElement>(".console-segment > .pick")];
            const current = nodes.indexOf(target.closest("button") as HTMLButtonElement);
            if (current >= 0) action = () => nodes[(current + (key === "arrowleft" ? -1 : 1) + nodes.length) % nodes.length]?.focus();
          }
        }
      }
      if (!action) return;
      event.preventDefault();
      action();
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [options]);
}
