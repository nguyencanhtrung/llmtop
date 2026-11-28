import { useDash } from "../dash.ts";
import { MobileSheet } from "./MobileSheet.tsx";
import { STYLES, type Style } from "./preferences.ts";

const label = { classic: "styleClassic", console: "styleConsole", donut: "styleDonut" } as const;
const description = { classic: "styleClassicDesc", console: "styleConsoleDesc", donut: "styleDonutDesc" } as const;

export function Settings({ style, providers, hidden, onStyle, onToggle, onClose }: {
  style: Style; providers: { name: string; sessions: number; color: string }[]; hidden: readonly string[];
  onStyle: (style: Style) => void; onToggle: (provider: string) => void; onClose: () => void;
}) {
  const { t, f } = useDash();
  return (
    <MobileSheet title={t("settings")} closeLabel={t("close")} onClose={onClose}>
      <fieldset className="shell-options">
        <legend>{t("style")}</legend>
        {STYLES.map((value) => (
          <label key={value}>
            <input type="radio" name="dashboard-style" checked={style === value} onChange={() => onStyle(value)} />
            <span><strong>{t(label[value])}</strong><small>{t(description[value])}</small></span>
          </label>
        ))}
      </fieldset>
      <fieldset className="shell-options">
        <legend>{t("providersShown")}</legend>
        {providers.map(({ name, sessions, color }) => (
          <label key={name}>
            <input type="checkbox" checked={!hidden.includes(name)} onChange={() => onToggle(name)} />
            <i className="shell-provider" style={{ background: `var(${color})` }} />
            <span>{name}</span><span className="shell-session-count">{f.int(sessions)} {t("shown")}</span>
          </label>
        ))}
        <p>{t("rescanProviders")}</p>
      </fieldset>
    </MobileSheet>
  );
}
