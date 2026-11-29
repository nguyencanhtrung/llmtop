import type { ReactNode } from "react";
import type { Lang } from "../i18n.tsx";
import type { Theme } from "./preferences.ts";

export function Header({ brand, status, refresh, lang, theme, themeLabel, settingsLabel, onLanguage, onTheme, onSettings, help, helpLabel }: {
  brand?: ReactNode; status: ReactNode; refresh: ReactNode; lang: Lang; theme: Theme; themeLabel: string; settingsLabel: string;
  onLanguage: (lang: Lang) => void; onTheme: () => void; onSettings: () => void; help?: () => void; helpLabel: string;
}) {
  return (
    <header className="shell-header">
      {brand}
      <div className="shell-status">{status}{refresh}</div>
      <div className="shell-actions">
        <div className="shell-languages">
          <button type="button" className="shell-button" aria-pressed={lang === "vi"} aria-label="Tiếng Việt" onClick={() => onLanguage("vi")}>VI</button>
          <button type="button" className="shell-button" aria-pressed={lang === "en"} aria-label="English" onClick={() => onLanguage("en")}>EN</button>
        </div>
        <button type="button" className="shell-button" aria-label={themeLabel} title={themeLabel} onClick={onTheme}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            {theme === "dark" ? <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>
              : <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />}
          </svg>
        </button>
        {help ? <button type="button" className="shell-button shell-help" aria-label={helpLabel} aria-haspopup="dialog" onClick={help}>?</button> : null}
        <button type="button" className="shell-button" aria-label={settingsLabel} title={settingsLabel} aria-haspopup="dialog" onClick={(event) => { event.currentTarget.focus(); onSettings(); }}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 3h4l.6 2.4 1.7 1 2.4-.7 2 3.5-1.8 1.7v2l1.8 1.7-2 3.5-2.4-.7-1.7 1L14 21h-4l-.6-2.6-1.7-1-2.4.7-2-3.5 1.8-1.7v-2L3.3 9.2l2-3.5 2.4.7 1.7-1L10 3z" /><circle cx="12" cy="12" r="3" /></svg>
        </button>
      </div>
    </header>
  );
}
