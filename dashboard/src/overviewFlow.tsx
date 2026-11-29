import { useId, useState } from "react";
import { useDash } from "./dash.ts";
import type { Fact, Metric } from "./model.ts";
import "./overview-flow.css";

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

export function OverviewCostNotes() {
  const { t } = useDash();
  return (
    <p className="hint overview-cost-notes">
      <strong>{t("usageCost")}</strong> · {t("costExplanation")}{" "}
      <strong>{t("saved")}</strong> · {t("savedTip")}.
    </p>
  );
}
