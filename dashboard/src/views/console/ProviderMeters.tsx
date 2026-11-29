import type { CSSProperties } from "react";
import { useDash } from "../../dash.ts";
import type { Fact } from "../../model.ts";
import { useStyleColors } from "../../shell/styleColors.ts";
import { providerBreakdown } from "../../vm/providerBreakdown.ts";

export function ProviderMeters({ F }: { F: Fact[] }) {
  const { M, f, L, t } = useDash();
  const colors = useStyleColors();
  const { providers, total } = providerBreakdown(M, F);
  if (!total) return null;
  const single = M.providers.length === 1;
  return (
    <section className="console-panel console-provider-panel" aria-label={t("out")}>
      {providers.map((provider) => single ? provider.models.map(([model, value]) => (
        <div className="console-provider-row" key={model}>
          <div><strong>{M.models[model]}</strong><span className="num">{f.pct(value / total)} · {f.cmp(value)}</span></div>
          <div className="console-meter"><span className="bar-fill" style={{ width: fWidth(value, total), "--c": `var(${colors.models[model]})` } as CSSProperties} /></div>
        </div>
      )) : (
        <div className="console-provider-row" key={provider.name}>
          <div><strong>{provider.name}</strong><span className="num">{f.pct(provider.output / total)} · {f.cmp(provider.output)} · {f.int(provider.sessions)} {t("shown")}</span></div>
          <div className="console-meter">{provider.models.map(([model, value]) => (
            <span key={model} className="bar-fill" title={`${M.models[model]} · ${f.cmp(value)}`}
              style={{ width: fWidth(value, total), "--c": `var(${colors.models[model]})` } as CSSProperties} />
          ))}</div>
          <ul className="legend">{provider.models.map(([model, value]) => <li key={model}><i style={{ background: `var(${colors.models[model]})` }} />{M.models[model]} <b>{f.cmp(value)}</b></li>)}</ul>
        </div>
      ))}
      {single ? <p className="console-hint">{L.onlyProvider(M.providers[0])}</p> : null}
    </section>
  );
}

const fWidth = (value: number, total: number) => `${value / total * 100}%`;
