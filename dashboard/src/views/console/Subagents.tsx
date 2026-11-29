import { RelatedSessions } from "../../sessionScope.tsx";
import { useDash } from "../../dash.ts";
import type { Fact } from "../../model.ts";
import { useStyleColors } from "../../shell/styleColors.ts";
import { buildSubagentsVM } from "../../vm/subagents.ts";
import { Empty } from "../../ui.tsx";
import { effortColor, ModelBands, ModelDot } from "./modelVisuals.tsx";

export function Subagents({ F }: { F: Fact[] }) {
  const { M, filter, t, L, f } = useDash();
  const { models: colors } = useStyleColors();
  const { all, per, subs, routes, types, subOut, models, subLv, moved, subCost, subRequests, lo, hi, same, ranked, subEff } = buildSubagentsVM(M, F, filter.model);
  if (!per.length) return <section className="card console-panel"><Empty /></section>;
  const count = subs.length;
  const share = (value: number, total: number) => value / (total || 1);
  const kpis = [
    { label: t("subs"), value: f.int(count) },
    { label: t("subCost"), value: f.usd(subCost), extra: L.ofAllCost(f.pct(share(subCost, all.c))) },
    { label: t("subRequests"), value: f.pct(share(subRequests, all.q)), extra: f.int(subRequests) },
    { label: t("otherModel"), value: count ? f.pct(share(moved, count)) : "—", extra: count ? f.int(moved) : undefined },
    { label: t("belowMain"), value: ranked ? f.pct(share(lo, ranked)) : "—", extra: ranked ? f.int(lo) : undefined },
  ];
  const metrics = [
    { label: t("cost"), value: subCost, total: all.c, fmt: f.usd, color: "--cost" },
    { label: t("requests"), value: subRequests, total: all.q, fmt: f.int, color: "--req-weak" },
    { label: t("out"), value: subOut, total: all.o, fmt: f.cmp, color: "--work" },
  ];
  const rankedEfforts = [
    { label: t("belowMain"), value: lo, color: "--effort-1" },
    { label: t("sameMain"), value: same, color: "--effort-2" },
    { label: t("aboveMain"), value: hi, color: "--effort-4" },
  ];
  const modelLegend = <ul className="console-model-legend">
    {models.map((m) => <li key={m}><ModelDot color={colors[m]} />{M.models[m]}</li>)}
  </ul>;
  const threadBands = (label: string, value: number, total: number, fmt: (n: number) => string, color: string) =>
    <ModelBands label={label} bands={[
      { label: t("mainThread"), share: share(total - value, total), color: "--req", value: fmt(total - value) },
      { label: t("subs"), share: share(value, total), color, value: fmt(value) },
    ]} />;
  return (
    <div className="console-view console-model-view">
      <dl className="console-sub-kpis">
        {kpis.map(({ label, value, extra }) => <div key={label}>
          <dt>{label}</dt><dd className="num">{value}</dd>
          {extra && <small>{extra}</small>}
        </div>)}
      </dl>
      <div className="console-model-columns console-sub-columns">
        <section className="card console-panel">
          <header><h2>{t("mainVsSub")}</h2><RelatedSessions F={F} scope="subagent" /><span className="hint">{t("cost")}</span></header>
          <div className="console-model-meter-list thread-share-grid">
            {metrics.map(({ label, value, total, fmt, color }) => <div className="console-model-meter-row" key={label}>
              <span>{label}</span>
              {threadBands(label, value, total, fmt, color)}
              <span className="num">{fmt(total - value)} / {fmt(value)}</span>
            </div>)}
            <ThreadLegend />
            {per.map((r) => <div className="console-model-meter-row console-sub-model-row" key={r.m}>
              <span title={r.n}><ModelDot color={colors[r.m]} />{r.n}</span>
              {threadBands(r.n, r.sub, r.tt.o, f.cmp, "--work")}
              <span className="num">{f.cmp(r.tt.o)} · {f.pct(share(r.sub, r.tt.o))}</span>
            </div>)}
          </div>
        </section>
        <section className="card console-panel">
          <header><h2>{t("subEffort")}</h2><span className="hint">{t("requests")}</span></header>
          {ranked > 0 && <div className="console-model-meter-list">
            {rankedEfforts.map(({ label, value, color }) => <div className="console-model-meter-row" key={label}>
              <span>{label}</span>
              <ModelBands label={label} bands={[{ label: t("requests"), share: share(value, ranked), color, value: f.int(value) }]} />
              <span className="num">{f.pct(share(value, ranked))}</span>
            </div>)}
          </div>}
          {subEff.length ? <>
            <ul className="console-model-legend">{subLv.map((e) => <li key={e}><ModelDot color={effortColor(e)} />{M.efforts[e]}</li>)}</ul>
            <div className="console-model-meter-list">
              {subEff.map(({ n, m, c }) => {
                const sum = c.reduce((a, b) => a + b, 0);
                return <div className="console-model-meter-row" key={m}>
                  <span title={n}><ModelDot color={colors[m]} />{n}</span>
                  <ModelBands label={n} bands={c.map((value, i) => ({
                    label: M.efforts[subLv[i]], share: share(value, sum), color: effortColor(subLv[i]),
                    value: `${f.int(value)} · ${f.pct(share(value, sum))}`,
                  }))} />
                </div>;
              })}
            </div>
          </> : <Empty />}
        </section>
      </div>
      <div className="console-model-columns">
        <section className="card console-panel">
          <header><h2>{t("routedTitle")}</h2><span className="hint">{f.int(count)} {t("subs")}</span></header>
          {modelLegend}
          {routes.length ? <div className="console-model-meter-list">
            {routes.map(({ n, p, row }) => {
              const sum = row.reduce((a, b) => a + b, 0);
              return <div className="console-model-meter-row" key={p}>
                <span title={n}><ModelDot color={colors[p]} />{n}</span>
                <ModelBands label={n} bands={row.map((value, m) => ({
                  label: L.spawnedOn(n, M.models[m]), share: share(value, sum), color: colors[m], value: f.int(value),
                }))} />
                <span className="num">{f.int(sum)}</span>
              </div>;
            })}
          </div> : <Empty />}
        </section>
        <section className="card console-panel">
          <header><h2>{t("subTypes")}</h2></header>
          {modelLegend}
          {types.length ? <table className="console-model-table">
            <thead><tr>
              {[t("subs"), t("count"), t("ranOn"), t("out")].map((label, i) => <th key={label} scope="col" className={i % 2 ? "num" : undefined}>{label}</th>)}
            </tr></thead>
            <tbody>{types.map(({ n, count, mix, o }) => <tr key={n}>
              <th scope="row" title={n}>{n}</th>
              <td className="num" data-label={t("count")}>{f.int(count)}</td>
              <td data-label={t("ranOn")}><ModelBands label={n} bands={mix.map((value, m) => ({
                label: M.models[m], share: share(value, count), color: colors[m],
                value: `${f.int(value)} · ${f.pct(share(value, count))}`,
              }))} /></td>
              <td className="num" data-label={t("out")}>{f.cmp(o)}</td>
            </tr>)}</tbody>
          </table> : <Empty />}
        </section>
      </div>
    </div>
  );
}

function ThreadLegend() {
  const { t } = useDash();
  return <ul className="console-model-legend">
    <li><ModelDot color="--req" />{t("mainThread")}</li><li><ModelDot color="--work" />{t("subs")}</li>
  </ul>;
}
