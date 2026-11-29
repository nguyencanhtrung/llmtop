import { useDash } from "../../dash.ts";
import type { Fact } from "../../model.ts";
import { useStyleColors } from "../../shell/styleColors.ts";
import { Delta } from "../../ui.tsx";
import { providerBreakdown } from "../../vm/providerBreakdown.ts";
import { Overview as SharedOverview } from "../console/Overview.tsx";
import { Ring } from "./Ring.tsx";

export function Overview({ F, list }: { F: Fact[]; list: string[] }) {
  return <SharedOverview F={F} list={list} hero={(output, prior) => <ProviderRing F={F} output={output} prior={prior} />} />;
}

function ProviderRing({ F, output, prior }: { F: Fact[]; output: number; prior?: number }) {
  const { M, f, t } = useDash();
  const colors = useStyleColors();
  const { providers, total } = providerBreakdown(M, F);
  const single = M.providers.length === 1;
  const providerColor = (name: string) => colors.providers[colors.providerNames.indexOf(name)] ?? "--prov-unknown";
  const segments = single ? providers.flatMap(({ models }) => models.map(([m, value]) => ({
    label: M.models[m], color: colors.models[m], value,
  }))) : providers.map(({ name, output: value }) => ({ label: name, color: providerColor(name), value }));

  return (
    <section className="donut-panel donut-provider-panel" aria-label={t("out")}>
      <Ring segments={segments}>
        <span>{t("out")}</span>
        <strong className="num">{f.cmp(output)}</strong>
        <small><Delta a={output} b={prior} side="none" /></small>
      </Ring>
      <div className="donut-provider-legends">
        {providers.map(({ name, sessions, output, models }) => (
          <section key={name}>
            <h2><i style={{ background: `var(${providerColor(name)})` }} />{name}<small className="num">{single ? `${f.int(sessions)} ${t("shown")}` : f.pct(output / (total || 1))}</small></h2>
            <ul>{models.map(([model, value]) => (
              <li key={model}><i style={{ background: `var(${colors.models[model]})` }} /><span title={M.models[model]}>{M.models[model]}</span>
                <b className="num">{f.cmp(value)}</b><small className="num">{f.pct(value / (total || 1))}</small></li>
            ))}</ul>
          </section>
        ))}
      </div>
    </section>
  );
}
