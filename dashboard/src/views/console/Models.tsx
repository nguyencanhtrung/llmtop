import type { ReactNode } from "react";
import { BreakdownSessions } from "../Breakdown.tsx";
import { useDash } from "../../dash.ts";
import type { Behavior, Fact } from "../../model.ts";
import { useStyleColors } from "../../shell/styleColors.ts";
import { buildModelsVM, type ModelsVM } from "../../vm/models.ts";
import { Disclosure } from "../../controls/Disclosure.tsx";
import { Empty, Info, tip, useCostKinds, type TipRow } from "../../ui.tsx";
import { effortColor, ModelBands, ModelDot } from "./modelVisuals.tsx";

const partColors = ["--work-weak", "--work", "--cost", "--req", "--req-weak"];

export function Models({ F }: { F: Fact[] }) {
  const { M, t, f, set } = useDash();
  const { models: colors } = useStyleColors();
  const data = buildModelsVM(M, F);
  const { all, providerCosts, per } = data;
  const modelLink = (m: number) => <button type="button" className="console-model-link" title={M.models[m]}
    onClick={() => set({ view: "overview", model: M.models[m] })}><ModelDot color={colors[m]} /><span>{M.models[m]}</span></button>;

  if (!per.length && !providerCosts.length) return <section className="console-panel"><Empty /></section>;
  return (
    <div className="console-view console-model-view">
      <section className="console-panel">
        <header><h2>{t("whereMoney")}</h2><strong className="num">{f.usd(all.c)}</strong></header>
        <p className="hint breakdown-note">{t("shareTotalCost")}</p>
        <div className="console-model-providers">
          {providerCosts.map(({ provider, models, cost }) => (
            <div className="console-model-provider" key={provider}>
              {M.providers.length > 1 && <h3>{M.providers[provider] ?? t("other")} <span className="num">· {f.usd(cost)}</span></h3>}
              <div className="console-model-meter-list">
                {models.map(({ model, cost }) => {
                  const share = all.c ? cost / all.c : 0;
                  const value = `${f.usd(cost)} · ${f.pct(share)}`;
                  return <div className="console-model-meter-row" key={model}>
                    <div className="breakdown-model-name">
                      {modelLink(model)}
                      <BreakdownSessions model={M.models[model]} provider={M.providers[provider]} />
                    </div>
                    <ModelBands label={M.models[model]} bands={[{ share, color: colors[model], label: t("cost"), value }]} />
                    <span className="num">{value}</span>
                  </div>;
                })}
              </div>
            </div>
          ))}
        </div>
        <ModelFigures rows={per} modelLink={modelLink} />
      </section>
      <Behaviors rows={data.behaviors} />
      <Efforts data={data.efforts} />
    </div>
  );
}

export function ModelFigures({ rows, modelLink }: { rows: ModelsVM["per"]; modelLink: (m: number) => ReactNode }) {
  const { t, f } = useDash();
  const kinds = useCostKinds();
  if (!rows.length) return null;
  return (
    <Disclosure label={t("figures")}>
      <table className="console-model-table">
        <thead><tr>
          {[t("model"), t("requests"), t("input"), t("out"), t("thinking"), t("cacheRead"), t("cacheWrite"), t("cost")].map((s) => <th key={s} scope="col">{s}</th>)}
        </tr></thead>
        <tbody>{rows.map(({ m, tt }) => (
          <tr key={m}>
            <th scope="row">{modelLink(m)}</th>
            <td className="num" data-label={t("requests")}>{f.int(tt.q)}</td>
            <td className="num" data-label={t("input")}>{f.cmp(tt.i)}</td>
            <td className="num" data-label={t("out")}>{f.cmp(tt.o)}</td>
            <td className="num" data-label={t("thinking")}>{f.pct(tt.th / (tt.o || 1))}</td>
            <td className="num" data-label={t("cacheRead")}>{f.cmp(tt.cr)}</td>
            <td className="num" data-label={t("cacheWrite")}>{f.cmp(tt.cw)}</td>
            <td className="num" data-label={t("cost")}>{f.usd(tt.c)}</td>
          </tr>
        ))}</tbody>
      </table>
      <table className="console-model-table">
        <thead><tr>
          {[t("model"), t("perM"), t("cache"), t("ctxPerReq"), t("costKinds")].map((s) => <th key={s} scope="col">{s}</th>)}
        </tr></thead>
        <tbody>{rows.map(({ n, m, tt, parts }) => {
          const tokens = tt.i + tt.cr + tt.cw + tt.o;
          const sum = parts.reduce((a, b) => a + b, 0);
          return <tr key={m}>
            <th scope="row">{modelLink(m)}</th>
            <td className="num" data-label={t("perM")}>{tokens ? f.usd((tt.c / tokens) * 1e6) : "—"}</td>
            <td className="num" data-label={t("cache")}>{tt.q ? f.pct(tt.hit) : "—"}</td>
            <td className="num" data-label={t("ctxPerReq")}>{tt.q ? f.cmp(tt.ctx) : "—"}</td>
            <td data-label={t("costKinds")}>{sum ? <ModelBands label={`${n} · ${f.usd(tt.c)}`} bands={parts.map((part, i) => ({
              share: part / sum, color: partColors[i], label: kinds[i].n, value: `${f.usd(part)} · ${f.pct(part / sum)}`,
            }))} /> : "—"}</td>
          </tr>;
        })}</tbody>
      </table>
    </Disclosure>
  );
}

export function Behaviors({ rows, panelClass = "console-panel" }: { rows: Behavior[]; panelClass?: string }) {
  const { M, t, L, f } = useDash();
  const { models: colors } = useStyleColors();
  if (!rows.length) return null;
  const fields = [
    { label: t("bOut"), val: (b: Behavior) => b.out, fmt: f.cmp, base: (b: Behavior) => [t("requests"), f.int(b.q)], why: (b: Behavior) => L.fewReq(f.int(b.q)) },
    { label: t("bThink"), val: (b: Behavior) => b.think, fmt: f.pct, base: (b: Behavior) => [t("requests"), f.int(b.q)], why: (b: Behavior) => L.fewReq(f.int(b.q)) },
    { label: t("bSteps"), val: (b: Behavior) => b.steps, fmt: f.dec, base: (b: Behavior) => [t("ownerTurns"), f.int(b.turns)], why: (b: Behavior) => b.main ? L.fewTurns(f.int(b.turns)) : t("onlySub") },
    { label: t("bTools"), val: (b: Behavior) => b.tools, fmt: f.dec, base: (b: Behavior) => [t("requests"), f.int(b.q)], why: (b: Behavior) => L.fewReq(f.int(b.q)) },
    { label: t("bFail"), val: (b: Behavior) => b.fail, fmt: f.pct, base: (b: Behavior) => [t("tools"), f.int(b.calls)], why: (b: Behavior) => L.fewCalls(f.int(b.calls)) },
    { label: t("bSpeed"), val: (b: Behavior) => b.tps, fmt: (v: number) => `${f.int(v)} ${t("tps")}`, base: (b: Behavior) => [t("oneModel"), f.int(b.timed)], why: (b: Behavior) => L.fewAlone(b.timed) },
  ];
  return (
    <section className={panelClass}>
      <header><h2>{t("behave")}</h2><span className="hint">{t("onAverage")}</span></header>
      <table className="console-model-table compact-metrics">
        <thead><tr><th scope="col">{t("model")}</th>{fields.map((field) => <th key={field.label} scope="col">{field.label}</th>)}</tr></thead>
        <tbody>{rows.map((b) => (
          <tr key={b.m}>
            <th scope="row" title={M.models[b.m]}><ModelDot color={colors[b.m]} />{M.models[b.m]}</th>
            {fields.map(({ label, val, fmt, base, why }) => {
              const value = val(b), [unit, total] = base(b);
              const detail: TipRow = [colors[b.m], unit, total];
              const explanation = value === null ? why(b) : undefined;
              return <td key={label} className="num" data-label={label}>
                <span tabIndex={0} aria-label={explanation}
                  data-tip={tip(M.models[b.m], explanation ? [["", explanation, ""]] : [detail])}>{value === null ? "—" : fmt(value)}</span>
              </td>;
            })}
          </tr>
        ))}</tbody>
      </table>
    </section>
  );
}

export function Efforts({ data, panelClass = "console-panel" }: { data: ModelsVM["efforts"]; panelClass?: string }) {
  const { M, t, L, f } = useDash();
  const { models: colors } = useStyleColors();
  const { lv, q, o, th, c, sq, so, sth, sc, k, ss, sw, n, sn, price, allC } = data;
  if (!lv.length) return null;
  const metrics = [
    { label: t("sess"), values: n, shares: sn, fmt: f.int },
    { label: t("requests"), values: q, shares: sq, fmt: f.int },
    { label: t("out"), values: o, shares: so, fmt: f.cmp },
    { label: t("thinking"), values: th, shares: sth, fmt: f.cmp },
    { label: t("cost"), values: c, shares: sc, fmt: f.usd },
  ];
  return (
    <div className="console-model-columns">
      <section className={panelClass}>
        <header><h2>{t("effShare")}</h2><span className="hint">{f.int(sw.length)} / {f.int(ss.length)} {t("switches")}</span></header>
        {lv.length > 1 && <p>{(sc[k] >= sq[k] ? L.leadMore : L.leadLess)(M.efforts[lv[k]], f.pct(sq[k]), f.pct(sc[k]))}</p>}
        <ul className="console-model-legend">{lv.map((e) => <li key={e}><ModelDot color={effortColor(e)} />{M.efforts[e]}</li>)}</ul>
        <div className="console-model-meter-list">
          {metrics.map(({ label, values, shares, fmt }) => (
            <div className="console-model-meter-row" key={label}>
              <span>{label}</span>
              <ModelBands label={label} bands={lv.map((e, i) => ({
                share: shares[i], color: effortColor(e), label: M.efforts[e], value: `${fmt(values[i])} · ${f.pct(shares[i])}`,
              }))} />
            </div>
          ))}
        </div>
      </section>
      <section className={panelClass}>
        <header><h2>{t("price")}</h2><Info label={t("howToRead")}><p>{t("priceInfo")}</p></Info></header>
        <table className="console-model-table compact-metrics">
          <thead><tr><th scope="col">{t("model")}</th>{lv.map((e) => <th scope="col" key={e}><ModelDot color={effortColor(e)} />{M.efforts[e]}</th>)}</tr></thead>
          <tbody>{price.map(({ n, m, cells }) => (
            <tr key={m}>
              <th scope="row" title={n}><ModelDot color={colors[m]} />{n}</th>
              {cells.map(({ e, q, o, th, c, vs }) => {
                const level = M.efforts[e], color = effortColor(e), high = M.efforts[2];
                const detail: TipRow[] = q ? [[color, t("requests"), f.int(q)], [color, `${t("thinking")} ${t("perReq")}`, f.cmp(th / q)],
                  [color, `${t("cost")} ${t("perReq")}`, f.usd3(c / q)], [color, t("costShare"), f.pct(c / allC)]] : [];
                if (vs) detail.push([color, `${t("vsLevel")} ${high}`, vs.r ? `${f.times(vs.r)} · ${L.nBoth(vs.n)}` : L.fewBoth(vs.n)]);
                return <td className="num" data-label={level} key={e}>
                  <span tabIndex={q ? 0 : undefined} data-tip={q ? tip(`${n} · ${level}`, detail) : undefined}>
                    {q ? f.cmp(o / q) : "—"}{vs?.r ? <small>{f.times(vs.r)} {high}</small> : null}
                  </span>
                </td>;
              })}
            </tr>
          ))}</tbody>
        </table>
      </section>
    </div>
  );
}
