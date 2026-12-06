import { useDash } from "../dash.ts";
import type { AutoScanSettings } from "../model.ts";
import { MobileSheet } from "./MobileSheet.tsx";
import { STYLES, type Style } from "./preferences.ts";

const label = { classic: "styleClassic", console: "styleConsole", donut: "styleDonut" } as const;
const description = { classic: "styleClassicDesc", console: "styleConsoleDesc", donut: "styleDonutDesc" } as const;
const INTERVAL_PRESETS = [30, 60, 120, 300, 900, 1800, 3600];
const formatInterval = (sec: number) => sec >= 3600 && sec % 3600 === 0 ? `${sec / 3600}h`
  : sec >= 60 && sec % 60 === 0 ? `${sec / 60}m` : `${sec}s`;

export function Settings({ style, providers, hidden, autoScan, autoScanBusy, autoScanError, onStyle, onToggle, onAutoScan, onClose }: {
  style: Style; providers: { name: string; sessions: number; color: string }[]; hidden: readonly string[];
  autoScan?: AutoScanSettings; autoScanBusy?: boolean; autoScanError?: string;
  onStyle: (style: Style) => void; onToggle: (provider: string) => void; onAutoScan?: (next: AutoScanSettings) => void; onClose: () => void;
}) {
  const { t, f } = useDash();
  const options = autoScan && !INTERVAL_PRESETS.includes(autoScan.intervalSec)
    ? [...INTERVAL_PRESETS, autoScan.intervalSec].sort((a, b) => a - b)
    : INTERVAL_PRESETS;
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
      {autoScan && onAutoScan ? (
        <fieldset className="shell-options">
          <legend>{t("autoScan")}</legend>
          <label>
            <input type="checkbox" checked={autoScan.enabled} disabled={autoScanBusy}
              onChange={() => onAutoScan({ ...autoScan, enabled: !autoScan.enabled })} />
            <span>{t("autoScanEnable")}</span>
          </label>
          <label>
            <span>{t("autoScanInterval")}</span>
            <select value={autoScan.intervalSec} disabled={!autoScan.enabled || autoScanBusy}
              onChange={(e) => onAutoScan({ ...autoScan, intervalSec: Number(e.target.value) })}>
              {options.map((sec) => <option key={sec} value={sec}>{formatInterval(sec)}</option>)}
            </select>
          </label>
          <p>{t("autoScanDesc")}</p>
          {autoScanError ? <p className="shell-error" role="alert">{autoScanError}</p> : null}
        </fieldset>
      ) : null}
    </MobileSheet>
  );
}
