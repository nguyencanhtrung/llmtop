import { RelatedSessions } from "../../sessionScope.tsx";
import "./activity-context.css";
import { useState, type ReactNode, type CSSProperties } from "react";
import { useDash } from "../../dash.ts";
import { type Fact } from "../../model.ts";
import { ACTIVITY_PREVIEW_SIZE as SHOWN, buildActivityVM, type ActivityVM } from "../../vm/activity.ts";
import { ChartSeg, Columns, Delta, Empty, HeatSeg, Info, Kpi, Stats, tip } from "../../ui.tsx";

// What the agent did: time on the model and on tools, owner turns, lines, compactions and agent time per owner turn
// against the window before; working time per day beside the hours of the week it fell in; lines per day; where the cache was rebuilt;
// tool calls with their failed part beside the skills used.
export function Activity({ F, list }: { F: Fact[]; list: string[] }) {
  const { M, S, filter, t, f, set } = useDash();
  const data = buildActivityVM(M, F, list, filter, S.heat);
  const { w, p, slots, timeRows, lineRows, idle, series, perTurnNow, perTurnPrior } = data;
  if (!w.ss.length) return <section className="card donut-panel"><Empty /></section>;

  const agent = w.api + w.tool;
  const previousAgent = p ? p.api + p.tool : undefined;
  const workTime = agent + w.idle;
  const workParts = [
    { key: "api", value: w.api, color: "dac-work" },
    { key: "tool", value: w.tool, color: "dac-cost" },
    { key: "idle", value: w.idle, color: "dac-idle" },
  ] as const;
  const selectDay = typeof slots[0] === "string" ? (day: string | number) => {
    if (typeof day === "string") set({ range: "", from: day, to: day });
  } : undefined;
  const hours = (h: number) => (h >= 1 ? `${f.dec(h)}h` : `${Math.round(h * 60)}m`);
  const kpi = (label: string, value: ReactNode, a: number, b: number | undefined, series: number[]) => (
    <Kpi label={label} value={value} d={<Delta a={a} b={p ? b : undefined} side="none" />} series={series} />
  );

  return (
    <div className="donut-view dac-view">
      <div className="donut-kpis dac-kpis">
        {kpi(t("time"), f.dur(agent / 60), agent, previousAgent, series.api.map((value, index) => value + series.tool[index]))}
        {kpi(`${t("lines")} · ${t("added")}`, `+${f.cmp(w.la)}`, w.la, p?.la, [])}
        {kpi(`${t("lines")} · ${t("removed")}`, `−${f.cmp(w.lr)}`, w.lr, p?.lr, [])}
        <Kpi label={t("failed")} value={f.pct(data.tools.errs / (data.tools.calls || 1))} d={f.int(data.tools.errs)} series={[]} />
        <Kpi label={t("rebuilt")} value={f.int(data.rebuild.count)}
          d={<>{f.usd(data.rebuild.r.idle.extra + data.rebuild.r.compaction.extra + data.rebuild.r.other.extra)} · {t("rbExtra")}</>} series={[]} />
      </div>
      <div className="donut-grid dac-grid dac-time-grid">
        <section className="card donut-panel">
          <header><h2>{t("time")}</h2><div className="segs"><b className="num">{f.dur(workTime / 60)}</b><ChartSeg /></div></header>
          {workTime > 0 ? <>
            <div className="dac-time-ring" aria-hidden="true" style={{
              "--model-stop": `${w.api / workTime * 100}%`,
              "--tool-stop": `${agent / workTime * 100}%`,
            } as CSSProperties}>
              <div><span>{t("time")}</span><strong className="num">{f.dur(workTime / 60)}</strong></div>
            </div>
            <ul className="dac-time-legend">{workParts.map(({ key, value, color }) => <li key={key}>
              <i className={color} /><span>{t(key)}</span><span className="num">{f.dur(value / 60)}</span>
              <b className="num">{f.pct(value / workTime)}</b>
            </li>)}</ul>
          </> : null}
          <Columns list={slots} rows={timeRows} groups={[{ n: t("api"), c: "dac-work" }, { n: t("tool"), c: "dac-cost" }]} metric="out" fmt={hours} onSlot={selectDay}
            extra={(i) => (idle[i] ? [["dac-req", t("idle"), hours(idle[i])]] : [])} />
          <Stats items={[
            { label: t("ownerTurns"), value: f.int(w.owner), sub: <Delta a={w.owner} b={p?.owner} side="none" /> },
            { label: t("compactions"), value: f.int(w.compact), sub: <Delta a={w.compact} b={p?.compact} side="none" /> },
            { label: t("perTurn"), value: f.dur(perTurnNow / 60), sub: <Delta a={perTurnNow} b={perTurnPrior} side="none" /> },
          ]} />
        </section>
        <section className="card donut-panel"><header><h2>{t("hours")}</h2><HeatSeg /></header><Heatmap data={data.heat} F={F} /></section>
      </div>
      <div className="donut-grid dac-grid">
        <Tools data={data.tools} />
        <Skills data={data.skills} />
      </div>
      <Rebuilds data={data.rebuild} sessionsLink={<RelatedSessions F={F} scope="rebuild" />} />
      <section className="card donut-panel">
        <header><h2>{t("lines")}</h2><ChartSeg /></header>
        <ul className="legend"><li><i className="dac-work" />{t("added")}<b>{f.cmp(w.la)}</b></li><li><i className="dac-req" />{t("removed")}<b>{f.cmp(w.lr)}</b></li></ul>
        <Columns list={slots} rows={lineRows} groups={[{ n: t("added"), c: "dac-work" }, { n: t("removed"), c: "dac-req" }]} metric="out" fmt={(v) => f.cmp(v)} onSlot={selectDay} />
      </section>
    </div>
  );
}

// Tool calls, most used first, each with its failed part; the lead says how many failed and which tool most of them came
// from. Past SHOWN rows the rest opens below.
function Tools({ data }: { data: ActivityVM["tools"] }) {
  const { t, L, f } = useDash();
  const [all, setAll] = useState(false);
  const { rows, calls, errs, tmax, worst } = data;
  const shown = all ? rows : rows.slice(0, SHOWN);
  return (
    <section className="card donut-panel">
      <header><h2>{t("tools")}</h2><span className="hint">{f.int(calls)} {t("calls")} · {f.int(rows.length)} {t("toolCount")}</span></header>
      {errs ? <Stats items={[
        { label: t("failed"), value: f.int(errs), tone: "err", sub: L.ofCalls(f.pct(errs / calls)) },
        { label: L.fromTool(worst[0]), value: f.pct(worst[1][1] / errs), meter: [worst[1][1] / errs, "dac-bad"], sub: t("ofFailures") },
      ]} /> : null}
      {rows.length ? <div className="rank tools">{shown.map(([n, [c, e]]) => [
        <span key={`n${n}`} className="n" title={n}>{n}</span>,
        <span key={`t${n}`} className="t"><span className="b" style={{ width: `${(c / tmax) * 100}%` }} data-tip={tip(n, [["dac-work", t("calls"), f.int(c)], ["dac-bad", t("errors"), f.int(e)]])}>{e ? <i style={{ width: `max(2px, ${(e / c) * 100}%)` }} /> : null}</span></span>,
        <span key={`v${n}`} className="val">{f.int(c)}<small className={e ? "err" : ""}>{f.pct(e / c)} {t("errors")}</small></span>,
      ])}</div> : <Empty />}
      {rows.length ? <ul className="legend dac-status-legend">
        <li><i className="dac-work" />{t("succeeded")}</li>
        <li><i className="dac-bad" />{t("errors")}</li>
      </ul> : null}
      {rows.length > SHOWN ? <button type="button" className="disc more" aria-expanded={all} onClick={() => setAll(!all)}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" /></svg>{all ? t("showFewer") : `${t("seeAll")} (${rows.length})`}
      </button> : null}
    </section>
  );
}
const SOURCE = { project: "srcProject", personal: "srcPersonal", plugin: "srcPlugin", builtin: "srcBuiltin", other: "srcOther" } as const;

// Skills retain source, command and agent counts, errors, sessions and most recent use.
function Skills({ data }: { data: ActivityVM["skills"] }) {
  const { t, f } = useDash();
  const [all, setAll] = useState(false);
  const { rows, uses, preview } = data;
  const shown = all ? rows : preview;
  return (
    <section className="card donut-panel">
      <header><h2>{t("skills")}</h2><span className="hint">{f.int(uses)} {t("uses")} · {f.int(rows.length)} {t("skillCount")}</span></header>
      {rows.length ? <>
        <div className="dac-table-wrap"><table className="donut-table dac-table compact-metrics">
          <thead><tr><th scope="col">{t("skills")}</th><th scope="col">{t("source")}</th>
            <th scope="col" className="num">{t("skillTyped")}</th><th scope="col" className="num">{t("skillAgent")}</th>
            <th scope="col" className="num">{t("errors")}</th><th scope="col" className="num">{t("sess")}</th><th scope="col">{t("lastUsed")}</th></tr></thead>
          <tbody>{shown.map((r) => <tr key={r.name} data-tip={tip(r.name, [
            ["dac-work", t("skillTyped"), f.int(r.command)], ["dac-cost", t("skillAgent"), f.int(r.agent)],
            ["dac-bad", t("errors"), f.int(r.errors)], ["", t("sess"), f.int(r.sessions)],
          ])}>
            <th scope="row" title={r.name}>{r.name}</th>
            <td data-label={t("source")}>{t(SOURCE[r.source])}</td>
            <td className="num" data-label={t("skillTyped")}>{f.int(r.command)}</td>
            <td className="num" data-label={t("skillAgent")}>{f.int(r.agent)}</td>
            <td className="num" data-label={t("errors")}>{f.int(r.errors)}</td>
            <td className="num" data-label={t("sess")}>{f.int(r.sessions)}</td>
            <td data-label={t("lastUsed")}>{r.last ? f.dshort(r.last) : "—"}</td>
          </tr>)}</tbody>
        </table></div>
        {rows.length > SHOWN ? <button type="button" className="disc more" aria-expanded={all} onClick={() => setAll(!all)}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" /></svg>{all ? t("showFewer") : `${t("seeAll")} (${rows.length})`}
        </button> : null}
      </> : <Empty />}
    </section>
  );
}

// Where the prompt cache had to be written again: the four causes with their count, rewritten tokens and extra cost
// over reading it; beside it, the idle ones by the time since the previous request.
function Rebuilds({ data, sessionsLink }: { data: ActivityVM["rebuild"]; sessionsLink: ReactNode }) {
  const { t, L, f } = useDash();
  const { r, count, gmax } = data;
  const rows = [["idle", t("rbIdle"), t("rbIdleTip")], ["compaction", t("rbCompaction"), t("rbCompactionTip")], ["other", t("rbOther"), t("rbOtherTip")], ["start", t("rbStart"), t("rbStartTip")]] as const;
  const gaps = [t("gapShort"), t("gapMid"), t("gapLong")];
  return (
    <div className="donut-grid dac-grid">
      <section className="card donut-panel">
        <header>
          <div className="ttl"><h2>{t("rebuilt")}</h2>{sessionsLink}<Info label={t("howToRead")}>
            <p>{t("rbInfo")}</p>
            <ul>{rows.map(([c, label, def]) => <li key={c}><b>{label}</b>: {def}</li>)}</ul>
          </Info></div>
          <span className="hint">{f.int(count)}</span>
        </header>
        {count ? <div className="dac-table-wrap"><table className="donut-table dac-table">
          <thead><tr><th /><th className="num">{t("count")}</th><th className="num">{t("rbTokens")}</th><th className="num">{t("rbExtra")}</th></tr></thead>
          <tbody>{rows.map(([c, label]) => (
            <tr key={c}>
              <th scope="row" className="name">{label}</th>
              <td className="num" data-label={t("count")}>{f.int(r[c].n)}</td>
              <td className="num" data-label={t("rbTokens")}>{r[c].n ? f.cmp(r[c].tokens) : "—"}</td>
              <td className="num" data-label={t("rbExtra")}>{c === "start" || !r[c].n ? "—" : f.usd(r[c].extra)}</td>
            </tr>
          ))}</tbody>
        </table></div> : <Empty />}
      </section>
      <section className="card donut-panel">
        <header><h2>{t("idleGap")}</h2><span className="hint">{t("rbIdle")}: {f.int(r.idle.n)}</span></header>
        {r.idle.n ? <Stats items={[
          { label: t("perBreak"), value: f.usd(r.idle.extra / r.idle.n), sub: t("onAverage") },
          { label: t("overHour"), value: f.pct(r.gaps[2] / r.idle.n), meter: [r.gaps[2] / r.idle.n, "dac-work"], sub: t("ofRebuilds") },
        ]} /> : null}
        {r.idle.n ? <div className="rank">{gaps.map((label, k) => [
          <span key={`n${k}`} className="n">{label}</span>,
          <span key={`t${k}`} className="t">{r.gaps[k] ? <span className="b dac-bad" style={{ width: `${(r.gaps[k] / gmax) * 100}%` }} /> : null}</span>,
          <span key={`v${k}`} className="val">{f.int(r.gaps[k])}</span>,
        ])}</div> : <Empty />}
      </section>
    </div>
  );
}

function Heatmap({ data, F }: { data: ActivityVM["heat"]; F: Fact[] }) {
  const { S, L, f, t } = useDash();
  const { g, max, peak, all, weekend, night, mid, most } = data;
  if (!max) return <Empty />;
  const requestMode = S.heat === "req";
  const metric = requestMode ? t("requests") : t("out");
  const show = requestMode ? f.int : f.cmp;
  const details = g.map((row) => row.map(() => ({ requests: 0, cost: 0, sessions: new Set<number>() })));
  for (const fact of F) {
    const weekday = (new Date(fact.d + "T00:00:00Z").getUTCDay() + 6) % 7;
    const entry = details[weekday][fact.h];
    entry.requests += fact.q;
    entry.cost += fact.c;
    entry.sessions.add(fact.s);
  }
  const step = Math.ceil(max / 4);
  const hour = (h: number) => `${String(h % 24).padStart(2, "0")}:00`;
  return <>
    <div className="heat dac-heat">
      {g.map((row, weekday) => [
        <span key={`r${weekday}`} className="rl">{L.wd[weekday]}</span>,
        ...row.map((value, h) => {
          const cell = details[weekday][h];
          const label = `${L.wd[weekday]} · ${hour(h)}–${hour(h + 1)}`;
          const rows: [string, string, string][] = [
            ["dac-req", t("requests"), f.int(cell.requests)],
            ["", t("sess"), f.int(cell.sessions.size)],
            ["dac-cost", t("cost"), f.usd(cell.cost)],
          ];
          if (!requestMode) rows.unshift(["dac-work", metric, show(value)]);
          return <span key={`${weekday}-${h}`} className={`dac-heat-cell dac-heat-${Math.ceil(value / step)}`}
            tabIndex={cell.sessions.size ? 0 : undefined} data-tip={tip(label, rows)}
            aria-label={`${label} · ${rows.map(([, key, val]) => `${key} ${val}`).join(" · ")}`} />;
        }),
      ])}
      <span />
      {g[0].map((_, h) => <span key={h} className="cl">{h % 3 === 0 ? h : ""}</span>)}
    </div>
    <ul className="legend dac-heat-legend">
      <li>{requestMode ? t("reqPerHour") : metric}</li>
      <li><i className="dac-heat-0" />0</li>
      {Array.from({ length: Math.ceil(max / step) }, (_, i) => {
        const from = i * step + 1, to = Math.min(max, (i + 1) * step);
        return <li key={i}><i className={`dac-heat-${i + 1}`} />{from === to ? show(from) : `${show(from)}–${show(to)}`}</li>;
      })}
    </ul>
    <Stats items={[
      { label: t("peak"), value: `${L.wd[peak[0]]} · ${hour(peak[1])}`, sub: `${show(max)} ${metric.toLowerCase()}` },
      { label: t("weekend"), value: f.pct(weekend / all), meter: [weekend / all, "dac-work"], sub: metric.toLowerCase() },
      { label: "22:00–6:00", value: f.pct(night / all), meter: [night / all, "dac-work"], sub: metric.toLowerCase() },
      { label: t("sameHour"), value: f.int(mid), dots: [mid, most], sub: L.atMost(f.int(most)) },
    ]} />
  </>;
}
