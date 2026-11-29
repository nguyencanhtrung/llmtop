import { useDash } from "../../dash.ts";
import type { Fact } from "../../model.ts";
import { useStyleColors } from "../../shell/styleColors.ts";
import { providerBreakdown } from "../../vm/providerBreakdown.ts";
import { Overview as SharedOverview } from "../console/Overview.tsx";
import { Ring, RingValue } from "./Ring.tsx";

export function Overview({ F, list }: { F: Fact[]; list: string[] }) {
  return <SharedOverview F={F} list={list} breakdown={<ProviderRing F={F} />} />;
}

function ProviderRing({ F }: { F: Fact[] }) {
  const { M, f, t } = useDash();
  const colors = useStyleColors();
  const { providers, total } = providerBreakdown(M, F);
  const single = providers.length === 1;
  const providerColor = (name: string) => colors.providers[colors.providerNames.indexOf(name)] ?? "--prov-unknown";
  const segments = single ? providers.flatMap(({ models }) => models.map(([m, value]) => ({
    label: M.models[m], color: colors.models[m], value,
  }))) : providers.map(({ name, output: value }) => ({ label: name, color: providerColor(name), value }));
  const leading = segments.reduce<typeof segments[number] | undefined>((best, segment) => (
    !best || segment.value > best.value ? segment : best
  ), undefined);

  return (
    <section className="donut-panel donut-provider-panel" aria-label={t("out")}>
      <Ring segments={segments}>
        {leading ? <><span>{leading.label}</span><RingValue value={f.pct(leading.value / (total || 1))} /></> : null}
      </Ring>
      <div className="donut-provider-legends">
        <p>{t("providerOutputShare")}</p>
        {providers.map(({ name, output, models }) => (
          <details key={name}>
            <summary>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" /></svg>
              <i aria-hidden="true" style={{ background: `var(${providerColor(name)})` }} />
              <span>{name}</span><small className="num">{f.pct(output / (total || 1))}</small>
              <span className="sr">{t("modelBreakdown")}</span>
            </summary>
            <ul aria-label={t("modelBreakdown")}>{models.map(([model, value]) => (
              <li key={model}><i aria-hidden="true" style={{ background: `var(${colors.models[model]})` }} /><span>{M.models[model]}</span>
                <b className="num">{f.cmp(value)}</b><small className="num">{f.pct(value / (total || 1))}</small></li>
            ))}</ul>
          </details>
        ))}
      </div>
    </section>
  );
}
