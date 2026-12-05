import { Fragment, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { useDash } from "./dash.ts";
import type { Fact, Metric } from "./model.ts";
import { Delta, Kpi } from "./ui.tsx";
import "./overview-flow.css";

const mobileOverview = "(max-width: 639px)";
const isMobileOverview = () => window.matchMedia(mobileOverview).matches;

function subscribeToOverviewWidth(onChange: () => void) {
  const media = window.matchMedia(mobileOverview);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

export function OverviewLayout({ primary, secondary, trend, breakdown, kpiClass }: {
  primary: ReactNode;
  secondary: ReactNode;
  trend: ReactNode;
  breakdown?: ReactNode;
  kpiClass: string;
}) {
  const mobile = useSyncExternalStore(subscribeToOverviewWidth, isMobileOverview, () => false);
  const chart = <Fragment key="trend">{trend}</Fragment>;
  const notes = <OverviewCostNotes key="cost-notes" />;
  const sources = <Fragment key="breakdown">{breakdown}</Fragment>;
  return [
    <div key="metrics" className={mobile ? `${kpiClass} overview-kpis-primary` : kpiClass}>{primary}{!mobile && secondary}</div>,
    ...(mobile ? [chart, <div key="secondary" className={kpiClass}>{secondary}</div>, notes, sources] : [notes, sources, chart]),
  ];
}

export function OverviewTokenKpi({ total, output, previousOutput, series }: {
  total: number; output: number; previousOutput?: number; series: number[];
}) {
  const { t, f } = useDash();
  return <Kpi label={t("outputAndTotalTokens")}
    value={<span className="overview-token-values" title={`${f.int(output)} / ${f.int(total)}`}>
      {f.cmp(output)} / {f.cmp(total)}
    </span>}
    d={<Delta a={output} b={previousOutput} side="none" />} series={series} />;
}

export function OverviewSessionsLink() {
  const { S, t, set } = useDash();
  const cost = S.metric === "cost";
  return <button type="button" className="link" onClick={() => set({
    view: "sessions", sort: cost ? "cost" : "out", dir: -1, q: "", sessionsBy: "",
  })}>{t(cost ? "sessionsByCost" : "sessionsByOutput")} →</button>;
}

export function OverviewDaySessions({ F }: { F: Fact[] }) {
  const { filter, S } = useDash();
  return <DaySessions key={JSON.stringify(filter)} F={F} metric={S.metric} />;
}

function DaySessions({ F, metric }: { F: Fact[]; metric: Metric }) {
  const { f, t, set } = useDash();
  const [day, setDay] = useState("");
  const id = useId();
  const dates = [...new Set(F.map(({ d }) => d))].sort().reverse();
  const selected = dates.includes(day) ? day : dates[0];
  if (!selected) return null;
  return (
    <div className="segs overview-day-sessions">
      {dates.length > 1 ? <>
        <label htmlFor={id}>{t("activeDay")}</label>
        <select id={id} className="field" value={selected} onChange={(event) => setDay(event.currentTarget.value)}>
          {dates.map((date) => <option key={date} value={date}>{f.dshort(date)}</option>)}
        </select>
      </> : <span>{f.dshort(selected)}</span>}
      <button type="button" className="field" onClick={() => set({
        view: "sessions", range: "", from: selected, to: selected, sort: metric === "cost" ? "cost" : "out",
        dir: -1, q: "", sessionsBy: "",
      })}>{t("viewDaySessions")}</button>
    </div>
  );
}

function OverviewCostNotes() {
  const { t } = useDash();
  return (
    <p className="hint overview-cost-notes">
      <strong>{t("usageCost")}</strong> · {t("costExplanation")}{" "}
      <strong>{t("saved")}</strong> · {t("savedTip")}.
    </p>
  );
}
