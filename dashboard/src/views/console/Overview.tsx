import { SessionLink } from "../SessionDetail.tsx";
import { effortColor } from "../../vm/colors.ts";
import type { CSSProperties, ReactNode } from "react";
import { useDash } from "../../dash.ts";
import { type Fact } from "../../model.ts";
import { buildOverviewVM } from "../../vm/overview.ts";
import { useStyleColors } from "../../shell/styleColors.ts";
import { ProviderMeters } from "./ProviderMeters.tsx";
import { OverviewLayout, OverviewDaySessions, OverviewSessionsLink, OverviewTokenKpi } from "../../overviewFlow.tsx";
import { Disclosure } from "../../controls/Disclosure.tsx";
import { ChartSeg, Columns, CostCell, Delta, Empty, Kpi, Legend, MetricSeg, SessionMix, SplitSeg, tip, useCostFlags, useCostKinds, type Side } from "../../ui.tsx";

export function Overview({ F, list, breakdown }: { F: Fact[]; list: string[]; breakdown?: ReactNode }) {
  const { M, S, filter, t, L, f, set } = useDash();
  const colors = useStyleColors();
  const { now, prev, totalTokens, rereadNow, rereadPrev, series, slots, hourly, split, groupIds, rows, sums, rowTotals, peak, average, activeCols: active, projects: ranked, top } = buildOverviewVM(M, F, list, filter, S,
    M.projectRank.filter((p) => colors.projects[p] !== "--proj-other"));
  const delta = (a: number, b: number | undefined, side: Side, points = false) => <Delta a={a} b={prev ? b : undefined} side={side} points={points} />;
  const tile = (label: string, value: ReactNode, d: ReactNode, series: number[]) => <Kpi label={label} value={value} d={d} series={series} />;
  const metric = S.metric, flags = useCostFlags(F);
  const kinds = useCostKinds();
  const groups = groupIds.map((id) => {
    switch (split) {
      case "kind": return { ...kinds[id], token: ["--work-weak", "--work", "--cost", "--req", "--req-weak"][id] };
      case "model": return { n: M.models[id], c: "token-swatch", token: colors.models[id] };
      case "provider": return { n: M.providers[id], c: "token-swatch", token: colors.providers[colors.providerNames.indexOf(M.providers[id])] };
      case "project": return id < 0 ? { n: t("other"), c: "token-swatch", token: "--proj-other" } : { n: M.projects[id], c: "token-swatch", token: colors.projects[id] };
      case "effort": return { n: M.efforts[id], c: "token-swatch", token: effortColor(id) };
    }
  });
  const activeCols = active.map((k) => ({ g: groups[k], k }));
  const projectMax = ranked[0]?.v || 1;
  return (
    <div className={breakdown ? "console-view donut-view" : "console-view"}>
      <OverviewLayout kpiClass={breakdown ? "overview-kpis console-kpis donut-kpis" : "overview-kpis console-kpis"}
        primary={<>
          {tile(t("usageCost"), <span className="overview-money">{f.usd(now.c)}{flags.length ? <sup className="flag" tabIndex={0} data-tip={tip(t("costNotes"), flags)}>*</sup> : null}</span>, delta(now.c, prev?.c, "none"), series.cost)}
          <OverviewTokenKpi total={totalTokens} output={now.o} previousOutput={prev?.o} series={series.out} />
          {tile(t("sess"), f.int(now.n), delta(now.n, prev?.n, "none"), series.sessions)}
        </>}
        secondary={<>
          {tile(t("cache"), f.pct(now.hit), delta(now.hit, prev?.hit, "up", true), series.hit)}
          {tile(t("saved"), <span className="overview-money" tabIndex={0} data-tip={tip(t("savedTip"), [])}>{f.usd(now.sv)}</span>, <>{L.reread(f.pct(rereadNow))} <Delta a={rereadNow} b={rereadPrev} side="down" points bare /></>, series.saved)}
          {tile(t("speed"), now.tps === null ? "—" : <>{f.int(now.tps)} <small>{t("tps")}</small></>, now.tps === null ? null : delta(now.tps, prev?.tps ?? undefined, "up"), series.speed)}
        </>}
        breakdown={breakdown ?? <ProviderMeters F={F} />}
        trend={(
          <section className="card console-panel">
            <header><h2>{hourly ? t("perHour") : t("perDay")}</h2><div className="segs"><MetricSeg /><SplitSeg split={split} /><ChartSeg /></div></header>
            <p className="console-hint">{t("peak")} {f.fmt(metric, peak)}{!hourly ? ` · ${t("avgPerDay")} ${f.fmt(metric, average)}` : ""}</p>
            <Legend groups={groups} sums={sums} metric={metric} />
            <Columns list={slots} rows={rows} groups={groups} metric={metric} onSlot={!hourly ? (slot) => set({ range: "", from: String(slot), to: String(slot) }) : undefined} />
            <OverviewDaySessions F={F} />
            <Disclosure label={hourly ? t("hourlyTable") : t("dailyTable")}>
              <div className="console-table-wrap"><table className="console-table">
                <thead><tr><th>{hourly ? t("hour") : t("day")}</th>{activeCols.map(({ g }) => <th key={g.n} className="num">{g.n}</th>)}{activeCols.length > 1 ? <th className="num">{t("total")}</th> : null}</tr></thead>
                <tbody>{slots.map((d, i) => (
                  <tr key={d}><th>{hourly ? d + ":00" : f.dshort(d as string)}</th>{activeCols.map(({ g, k }) => <td key={k} className="num" data-label={g.n}>{rows[i][k] ? f.fmt(metric, rows[i][k]) : "—"}</td>)}{activeCols.length > 1 ? <td className="num name" data-label={t("total")}>{f.fmt(metric, rowTotals[i])}</td> : null}</tr>
                ))}</tbody>
              </table></div>
            </Disclosure>
          </section>
        )}
      />
      <div className="console-grid console-overview-bottom">
        <section className="card console-panel">
          <header><h2>{t("topSessions")}</h2><OverviewSessionsLink /></header>
          <div className="console-table-wrap"><table className="console-table console-top-sessions">
            <thead><tr><th className="o1">{t("project")}</th><th>{t("title")}</th><th className="o1">{t("start")}</th><th className="num o1">{t("dur")}</th><th className="o2">{t("model")}</th><th className="num">{t("outS")}</th><th className="num">{t("cost")}</th></tr></thead>
            <tbody>{top.length ? top.map((r) => (
              <tr key={r.s}>
                <th className="name o1"><button className="rowlink" title={M.projects[r.x.p]} onClick={() => set({ project: M.projectIds[r.x.p] })}>{M.projects[r.x.p]}</button></th>
                <td data-label={t("title")}><SessionLink session={r.x} /></td>
                <td data-label={t("start")} className="o1">{f.startText(r.x)}</td>
                <td data-label={t("dur")} className="num o1">{f.dur(r.x.dur)}</td>
                <td data-label={t("model")} className="o2">{M.models[r.x.parent] ?? ""}<SessionMix r={r} colors={colors.models} /></td>
                <td data-label={t("out")} className="num">{f.cmp(r.o)}</td>
                <td data-label={t("cost")} className="num"><CostCell r={r} /></td>
              </tr>
            )) : <tr><td colSpan={7} className="empty">{t("nodata")}</td></tr>}</tbody>
          </table></div>
        </section>
        <section className="card console-panel"><header><h2>{t("topProjects")}</h2><button className="link" onClick={() => set({ view: "projects" })}>{t("seeAll")} →</button></header>{ranked.length ? <div className="console-project-rank">{ranked.map(({ p, v }) => (
          <div key={p}><button className="rowlink" title={M.projects[p]} onClick={() => set({ project: M.projectIds[p] })}>{M.projects[p]}</button>
            <div className="console-meter"><span className="bar-fill" style={{ width: `${v / projectMax * 100}%`, "--c": `var(${colors.projects[p]})` } as CSSProperties} /></div>
            <span className="num">{f.fmt(metric, v)}</span></div>
        ))}</div> : <Empty />}</section>
      </div>
    </div>
  );
}
