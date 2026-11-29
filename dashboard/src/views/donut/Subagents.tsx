import { useDash } from "../../dash.ts";
import type { Fact } from "../../model.ts";
import { useStyleColors } from "../../shell/styleColors.ts";
import { Empty } from "../../ui.tsx";
import { buildSubagentsVM } from "../../vm/subagents.ts";
import { effortColor, ModelBands, ModelDot } from "../console/modelVisuals.tsx";
import "./models-subagents.css";

export function Subagents({ F }: { F: Fact[] }) {
  const { M, filter, t, L, f } = useDash();
  const { models: colors } = useStyleColors();
  const { all, per, subs, routes, types, subOut, models, subLv, moved, subCost, subRequests, lo, hi, same, ranked, subEff } = buildSubagentsVM(M, F, filter.model);
  if (!per.length) return <section className="donut-panel"><Empty /></section>;
  const count = subs.length;
  const share = (value: number, total: number) => value / (total || 1);
  const rankedEfforts = [
    { label: t("belowMain"), value: lo, color: "--effort-1" },
    { label: t("sameMain"), value: same, color: "--effort-2" },
    { label: t("aboveMain"), value: hi, color: "--effort-4" },
  ];
  const kpis = [
    { label: t("subs"), value: f.int(count) },
    { label: t("subCost"), value: f.usd(subCost), detail: L.ofAllCost(f.pct(share(subCost, all.c))), cost: true },
    { label: t("subRequests"), value: f.pct(share(subRequests, all.q)), detail: f.int(subRequests) },
    { label: t("otherModel"), value: count ? f.pct(share(moved, count)) : "—", detail: count ? f.int(moved) : undefined },
    { label: t("belowMain"), value: ranked ? f.pct(share(lo, ranked)) : "—", detail: ranked ? f.int(lo) : undefined },
  ];
  const split = (label: string, value: number, total: number, fmt: (n: number) => string, color: string) =>
    <ModelBands label={label} bands={[
      { label: t("mainThread"), share: share(total - value, total), color: "--req", value: fmt(total - value) },
      { label: t("subs"), share: share(value, total), color, value: fmt(value) },
    ]} />;

  return (
    <div className="donut-view donut-model-view">
      <dl className="donut-sub-kpis">
        {kpis.map(({ label, value, detail, cost }) => (
          <div key={label}>
            <dt>{label}</dt><dd className={cost ? "num donut-sub-cost" : "num"}>{value}</dd>
            {detail && <small>{detail}</small>}
          </div>
        ))}
      </dl>
      <div className="donut-model-columns donut-sub-columns">
        <section className="donut-panel">
          <header><h2>{t("mainVsSub")}</h2><span className="hint">{t("cost")}</span></header>
          <div className="donut-thread-cost-summary">
            <span><ModelDot color="--req" />{t("mainThread")} <strong className="num">{f.usd(all.c - subCost)}</strong></span>
            <span><ModelDot color="--cost" />{t("subs")} <strong className="num">{f.usd(subCost)}</strong></span>
          </div>
          <div className="donut-thread-meter">{split(t("cost"), subCost, all.c, f.usd, "--cost")}</div>
          <div className="donut-model-meter-list">
            {[
              { label: t("requests"), value: subRequests, total: all.q, fmt: f.int, color: "--req-weak" },
              { label: t("out"), value: subOut, total: all.o, fmt: f.cmp, color: "--work" },
            ].map(({ label, value, total, fmt, color }) => (
              <div className="donut-model-meter-row" key={label}>
                <span>{label}</span>{split(label, value, total, fmt, color)}
                <span className="num">{f.pct(share(total - value, total))} / {f.pct(share(value, total))}</span>
              </div>
            ))}
          </div>
          <ul className="console-model-legend">
            <li><ModelDot color="--req" />{t("mainThread")}</li><li><ModelDot color="--work" />{t("subs")}</li>
          </ul>
          <div className="donut-model-meter-list">
            {per.map((r) => <div className="donut-model-meter-row" key={r.m}>
              <span title={r.n}><ModelDot color={colors[r.m]} />{r.n}</span>
              {split(r.n, r.sub, r.tt.o, f.cmp, "--work")}
              <span className="num">{f.cmp(r.tt.o)} · {f.pct(share(r.sub, r.tt.o))}</span>
            </div>)}
          </div>
        </section>
        <section className="donut-panel">
          <header><h2>{t("subEffort")}</h2><span className="hint">{t("requests")}</span></header>
          {ranked > 0 && <div className="donut-sub-effort-summary">
            <ModelBands label={t("subEffort")} bands={rankedEfforts.map(({ label, value, color }) => ({
              label, color, share: share(value, ranked), value: f.pct(share(value, ranked)),
            }))} />
            <ul>{rankedEfforts.map(({ label, value, color }) => (
              <li key={label}><span><ModelDot color={color} />{label}</span><strong className="num">{f.pct(share(value, ranked))}</strong></li>
            ))}</ul>
          </div>}
          {subEff.length ? <>
            <ul className="console-model-legend">{subLv.map((e) => <li key={e}><ModelDot color={effortColor(e)} />{M.efforts[e]}</li>)}</ul>
            <div className="donut-model-meter-list">
              {subEff.map(({ n, m, c }) => {
                const sum = c.reduce((a, b) => a + b, 0);
                return <div className="donut-model-meter-row" key={m}>
                  <span title={n}><ModelDot color={colors[m]} />{n}</span>
                  <ModelBands label={n} bands={c.map((value, i) => ({
                    label: M.efforts[subLv[i]], share: share(value, sum), color: effortColor(subLv[i]),
                    value: `${f.int(value)} · ${f.pct(share(value, sum))}`,
                  }))} />
                  <small className="hint">{subLv.filter((_, i) => c[i] > 0).map((e) => M.efforts[e]).join(" · ")}</small>
                </div>;
              })}
            </div>
          </> : <Empty />}
        </section>
      </div>
      <div className="donut-model-columns">
        <section className="donut-panel">
          <header><h2>{t("routedTitle")}</h2><span className="hint">{f.int(count)} {t("subs")}</span></header>
          {routes.length ? (
            <ul className="donut-sub-routes">
              {routes.flatMap(({ n, p, row }) => row.flatMap((value, m) => value ? (
                <li key={`${p}-${m}`}>
                  <span title={n}><ModelDot color={colors[p]} />{n}</span><span aria-hidden="true">→</span>
                  <span title={M.models[m]}><ModelDot color={colors[m]} />{M.models[m]}</span>
                  <strong className="num" aria-label={L.spawnedOn(n, M.models[m]) + " " + f.int(value)}>{f.int(value)}</strong>
                </li>
              ) : []))}
            </ul>
          ) : <Empty />}
        </section>
        <section className="donut-panel">
          <header><h2>{t("subTypes")}</h2></header>
          <ul className="console-model-legend">{models.map((m) => <li key={m}><ModelDot color={colors[m]} />{M.models[m]}</li>)}</ul>
          {types.length ? <table className="console-model-table">
            <thead><tr>{[t("subs"), t("count"), t("ranOn"), t("out")].map((label) =>
              <th key={label} scope="col">{label}</th>
            )}</tr></thead>
            <tbody>{types.map(({ n, count, mix, o }) => <tr key={n}>
              <th scope="row" title={n}>{n}</th>
              <td className="num" data-label={t("count")}>{f.int(count)}</td>
              <td data-label={t("ranOn")}><ModelBands label={n} bands={mix.map((value, m) => ({
                label: M.models[m], share: share(value, count), color: colors[m], value: f.int(value),
              }))} /></td>
              <td className="num" data-label={t("out")}>{f.cmp(o)}</td>
            </tr>)}</tbody>
          </table> : <Empty />}
        </section>
      </div>
    </div>
  );
}
