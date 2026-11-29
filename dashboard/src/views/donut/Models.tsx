import { useDash } from "../../dash.ts";
import type { Fact } from "../../model.ts";
import { useStyleColors } from "../../shell/styleColors.ts";
import { Empty } from "../../ui.tsx";
import { buildModelsVM } from "../../vm/models.ts";
import { Behaviors, Efforts, ModelFigures } from "../console/Models.tsx";
import { ModelBands, ModelDot } from "../console/modelVisuals.tsx";
import { Ring, RingValue } from "./Ring.tsx";
import "./models-subagents.css";

export function Models({ F }: { F: Fact[] }) {
  const { M, t, f, set } = useDash();
  const colors = useStyleColors();
  const { all, providerCosts, per, behaviors, efforts } = buildModelsVM(M, F);
  const providers = providerCosts.map(({ provider, cost, models }) => {
    const name = M.providers[provider] ?? t("other");
    const index = colors.providerNames.indexOf(name);
    return { provider, label: name, color: colors.providers[index] ?? "--prov-unknown", value: cost, models };
  });
  const segments = M.providers.length > 1 ? providers : providers.flatMap(({ models }) =>
    models.map(({ model, cost }) => ({ label: M.models[model], color: colors.models[model], value: cost })));
  const modelLink = (m: number) => <button type="button" className="console-model-link" title={M.models[m]}
    onClick={() => set({ view: "overview", model: M.models[m] })}><ModelDot color={colors.models[m]} /><span>{M.models[m]}</span></button>;

  if (!providerCosts.length) return <section className="donut-panel"><Empty /></section>;
  return (
    <div className="donut-view donut-model-view">
      <section className="donut-panel">
        <header><h2>{t("whereMoney")}</h2></header>
        <p className="hint breakdown-note">{t("shareTotalCost")}</p>
        <div className="donut-model-summary">
          <div className="donut-model-ring">
            <Ring segments={segments}><RingValue value={f.usd(all.c)} /><small>{t("cost")}</small></Ring>
          </div>
          <div className="donut-model-providers">
            {providers.map(({ provider, label, color, value, models }) => (
              <div className="donut-model-provider" key={provider}>
                <header><h3><ModelDot color={color} />{label}</h3><strong className="num">{f.usd(value)}</strong></header>
                <ul>{models.map(({ model, cost }) => (
                  <li key={model}>
                    {modelLink(model)}
                    <ModelBands label={M.models[model]} model={M.models[model]} provider={M.providers[provider]}
                      bands={[{ share: all.c ? cost / all.c : 0, color: colors.models[model], label: t("cost"), value: f.usd(cost) }]} />
                    <span className="num">{f.usd(cost)}</span>
                    <small className="num">{f.pct(all.c ? cost / all.c : 0)}</small>
                  </li>
                ))}</ul>
              </div>
            ))}
          </div>
        </div>
        <ModelFigures rows={per} modelLink={modelLink} />
      </section>
      <Behaviors rows={behaviors} panelClass="donut-panel" />
      <Efforts data={efforts} panelClass="donut-panel" />
    </div>
  );
}
