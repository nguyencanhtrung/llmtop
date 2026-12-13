import { SessionLink } from "../SessionDetail.tsx";
import type { ReactNode } from "react";
import { useDash } from "../../dash.ts";
import { type Fact } from "../../model.ts";
import { buildOverviewVM } from "../../vm/overview.ts";
import { OverviewLayout, OverviewDaySessions, OverviewSessionsLink, OverviewTokenKpi } from "../../overviewFlow.tsx";
import { Disclosure } from "../../controls/Disclosure.tsx";
import { ChartSeg, Columns, CostCell, Delta, Empty, Kpi, Legend, MetricSeg, Rank, SessionMix, SplitSeg, tip, useCostFlags, useCostKinds, type Side } from "../../ui.tsx";

export function Overview({ F, list }: { F: Fact[]; list: string[] }) {
  const { M, S, filter, t, L, f, set } = useDash();
  const { now, prev, totalTokens, rereadNow, rereadPrev, series, slots, hourly, split, groupIds, rows, sums, activeCols: active, projects: ranked, top } = buildOverviewVM(M, F, list, filter, S);
  const delta = (a: number, b: number | undefined, side: Side, points = false) => <Delta a={a} b={prev ? b : undefined} side={side} points={points} />;
  const tile = (label: string, value: ReactNode, d: ReactNode, series: number[]) => <Kpi label={label} value={value} d={d} series={series} />;
  const metric = S.metric, flags = useCostFlags(F);
  const kinds = useCostKinds();
  const groups = groupIds.map((id) => {
    switch (split) {
      case "kind": return kinds[id];
      case "model": return { n: M.models[id], c: M.mColor(id) };
      case "provider": return { n: M.providers[id], c: M.prColor(id) };
      case "project": return id < 0 ? { n: t("other"), c: "c0" } : { n: M.projects[id], c: M.pColor(id) };
      case "effort": return { n: M.efforts[id], c: "v" + id };
    }
  });
  const activeCols = active.map((k) => ({ g: groups[k], k }));
  const projects = ranked.map(({ p, v }) => ({ n: M.projects[p], v, onClick: () => set({ project: M.projectIds[p] }) }));
  return (
    <div className="stack">
      <OverviewLayout kpiClass="grid kpis overview-kpis"
        primary={<>
          <OverviewTokenKpi total={totalTokens} output={now.o} previousOutput={prev?.o} series={series.out} />
          {tile(t("usageCost"), <span className="overview-money">{f.usd(now.c)}{flags.length ? <sup className="flag" tabIndex={0} data-tip={tip(t("costNotes"), flags)}>*</sup> : null}</span>, delta(now.c, prev?.c, "none"), series.cost)}
          {tile(t("sess"), f.int(now.n), delta(now.n, prev?.n, "none"), series.sessions)}
        </>}
        secondary={<>
          {tile(t("cache"), f.pct(now.hit), delta(now.hit, prev?.hit, "up", true), series.hit)}
          {tile(t("saved"), <span className="overview-money" tabIndex={0} data-tip={tip(t("savedTip"), [])}>{f.usd(now.sv)}</span>, <>{L.reread(f.pct(rereadNow))} <Delta a={rereadNow} b={rereadPrev} side="down" points bare /></>, series.saved)}
          {tile(t("speed"), now.tps === null ? "—" : <>{f.int(now.tps)} <small>{t("tps")}</small></>, now.tps === null ? null : delta(now.tps, prev?.tps ?? undefined, "up"), series.speed)}
        </>}
        trend={(
          <section className="card">
            <header><h2>{hourly ? t("perHour") : t("perDay")}</h2><div className="segs"><MetricSeg /><SplitSeg split={split} /><ChartSeg /></div></header>
            <Legend groups={groups} sums={sums} metric={metric} />
            <Columns list={slots} rows={rows} groups={groups} metric={metric} onSlot={!hourly ? (slot) => set({ range: "", from: String(slot), to: String(slot) }) : undefined} />
            <OverviewDaySessions F={F} />
            <Disclosure label={hourly ? t("hourlyTable") : t("dailyTable")}>
              <div className="scroll"><table>
                <thead><tr><th>{hourly ? t("hour") : t("day")}</th>{activeCols.map(({ g }) => <th key={g.n} className="num">{g.n}</th>)}{activeCols.length > 1 ? <th className="num">{t("total")}</th> : null}</tr></thead>
                <tbody>{slots.map((d, i) => (
                  <tr key={d}><th>{hourly ? d + ":00" : f.dshort(d as string)}</th>{activeCols.map(({ k }) => <td key={k} className="num">{rows[i][k] ? f.fmt(metric, rows[i][k]) : "—"}</td>)}{activeCols.length > 1 ? <td className="num name">{f.fmt(metric, activeCols.reduce((a, { k }) => a + rows[i][k], 0))}</td> : null}</tr>
                ))}</tbody>
              </table></div>
            </Disclosure>
          </section>
        )}
      />
      <div className="grid two">
        <section className="card">
          <header><h2>{t("topSessions")}</h2><OverviewSessionsLink /></header>
          <div className="scroll"><table className="top-sessions">
            <thead><tr><th className="o1">{t("project")}</th><th>{t("title")}</th><th className="o1">{t("start")}</th><th className="num o1">{t("dur")}</th><th className="o2">{t("model")}</th><th className="num">{t("out")}</th><th className="num">{t("cost")}</th></tr></thead>
            <tbody>{top.length ? top.map((r) => (
              <tr key={r.s}>
                <th className="name o1"><span className="clip" title={M.projects[r.x.p]}>{M.projects[r.x.p]}</span></th>
                <td><SessionLink session={r.x} /><span className="sub ph"><span className="phclip" title={M.projects[r.x.p]}>{M.projects[r.x.p]}</span> · {f.dur(r.x.dur)}</span></td>
                <td className="o1">{f.startText(r.x)}</td>
                <td className="num o1">{f.dur(r.x.dur)}</td>
                <td className="o2">{M.models[r.x.parent] ?? ""}<SessionMix r={r} /></td>
                <td className="num">{f.cmp(r.o)}</td>
                <td className="num"><CostCell r={r} /></td>
              </tr>
            )) : <tr><td colSpan={7} className="empty">{t("nodata")}</td></tr>}</tbody>
          </table></div>
        </section>
        <section className="card"><header><h2>{t("topProjects")}</h2><button className="link" onClick={() => set({ view: "projects" })}>{t("seeAll")} →</button></header>{projects.length ? <Rank rows={projects} metric={metric} /> : <Empty />}</section>
      </div>
    </div>
  );
}
