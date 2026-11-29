import { RelatedSessions } from "../../sessionScope.tsx";
import { Fragment, useState, type ReactNode } from "react";
import { useDash } from "../../dash.ts";
import { type Fact } from "../../model.ts";
import { ACTIVITY_PREVIEW_SIZE as SHOWN, buildActivityVM, type ActivityVM } from "../../vm/activity.ts";
import { ChartSeg, Columns, Delta, Empty, Heat, HeatSeg, Info, Kpi, Stats, tip } from "../../ui.tsx";

// What the agent did: time on the model and on tools, owner turns, lines, compactions and agent time per owner turn
// against the window before; working time per day beside the hours of the week it fell in; lines per day; where the cache was rebuilt;
// tool calls with their failed part beside the skills used.
export function Activity({ F, list }: { F: Fact[]; list: string[] }) {
  const { M, S, filter, t, f } = useDash();
  const data = buildActivityVM(M, F, list, filter, S.heat);
  const { w, p, slots, timeRows, lineRows, idle, series, perTurnNow, perTurnPrior } = data;
  if (!w.ss.length) return <section className="card"><Empty /></section>;

  const hours = (h: number) => (h >= 1 ? `${f.dec(h)}h` : `${Math.round(h * 60)}m`);
  const kpi = (label: string, value: ReactNode, a: number, b: number | undefined, series: number[]) => (
    <Kpi label={label} value={value} d={<Delta a={a} b={p ? b : undefined} side="none" />} series={series} />
  );

  return (
    <div className="stack">
      <div className="grid kpis">
        {kpi(t("api"), f.dur(w.api / 60), w.api, p?.api, series.api)}
        {kpi(t("tool"), f.dur(w.tool / 60), w.tool, p?.tool, series.tool)}
        {kpi(t("ownerTurns"), f.int(w.owner), w.owner, p?.owner, series.owner)}
        {kpi(t("linesAR"), <>{f.cmp(w.la)} <small>/ {f.cmp(w.lr)}</small></>, w.la + w.lr, p ? p.la + p.lr : undefined, series.lines)}
        {kpi(t("compactions"), f.int(w.compact), w.compact, p?.compact, series.compact)}
        {kpi(t("perTurn"), f.dur(perTurnNow / 60), perTurnNow, perTurnPrior, series.perTurn)}
      </div>
      <div className="grid half">
        <section className="card">
          <header><h2>{t("time")}</h2><div className="segs"><span className="hint">{t("idle")}: {f.dur(w.idle / 60)}</span><ChartSeg /></div></header>
          <ul className="legend"><li><i className="c1" />{t("api")}<b>{f.dur(w.api / 60)}</b></li><li><i className="c3" />{t("tool")}<b>{f.dur(w.tool / 60)}</b></li></ul>
          <Columns list={slots} rows={timeRows} groups={[{ n: t("api"), c: "c1" }, { n: t("tool"), c: "c3" }]} metric="out" fmt={hours}
            extra={(i) => (idle[i] ? [["c0", t("idle"), hours(idle[i])]] : [])} />
        </section>
        <section className="card"><header><h2>{t("hours")}</h2><HeatSeg /></header><Heat data={data.heat} by={S.heat} /></section>
      </div>
      <section className="card">
        <header><h2>{t("lines")}</h2><ChartSeg /></header>
        <ul className="legend"><li><i className="c1" />{t("added")}<b>{f.cmp(w.la)}</b></li><li><i className="c4" />{t("removed")}<b>{f.cmp(w.lr)}</b></li></ul>
        <Columns list={slots} rows={lineRows} groups={[{ n: t("added"), c: "c1" }, { n: t("removed"), c: "c4" }]} metric="out" fmt={(v) => f.cmp(v)} />
      </section>
      <Rebuilds data={data.rebuild} sessionsLink={<RelatedSessions F={F} scope="rebuild" />} />
      <div className="grid half">
      <Tools data={data.tools} />
      <Skills data={data.skills} />
      </div>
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
    <section className="card">
      <header><h2>{t("tools")}</h2><span className="hint">{f.int(calls)} {t("calls")} · {f.int(rows.length)} {t("toolCount")}</span></header>
      {errs ? <Stats items={[
        { label: t("failed"), value: f.int(errs), tone: "err", sub: L.ofCalls(f.pct(errs / calls)) },
        { label: L.fromTool(worst[0]), value: f.pct(worst[1][1] / errs), meter: [worst[1][1] / errs, "cneg"], sub: t("ofFailures") },
      ]} /> : null}
      {rows.length ? <div className="rank tools">{shown.map(([n, [c, e]]) => [
        <span key={`n${n}`} className="n" title={n}>{n}</span>,
        <span key={`t${n}`} className="t"><span className="b" style={{ width: `${(c / tmax) * 100}%` }} data-tip={tip(n, [["c1", t("calls"), f.int(c)], ["neg", t("errors"), f.int(e)]])}>{e ? <i style={{ width: `max(2px, ${(e / c) * 100}%)` }} /> : null}</span></span>,
        <span key={`v${n}`} className="val">{f.int(c)}<small className={e ? "err" : ""}>{f.pct(e / c)} {t("errors")}</small></span>,
      ])}</div> : <Empty />}
      {rows.length > SHOWN ? <button type="button" className="disc more" aria-expanded={all} onClick={() => setAll(!all)}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" /></svg>{all ? t("showFewer") : `${t("seeAll")} (${rows.length})`}
      </button> : null}
    </section>
  );
}
const SOURCE = { project: "srcProject", personal: "srcPersonal", plugin: "srcPlugin", builtin: "srcBuiltin", other: "srcOther" } as const;

// Skills by where they were loaded from, most used first: each bar splits what the owner typed as a command from what the
// agent called on its own, with its failed calls at the end. Past SHOWN rows the rest opens below.
function Skills({ data }: { data: ActivityVM["skills"] }) {
  const { t, f } = useDash();
  const [all, setAll] = useState(false);
  const { rows, uses, preview, max } = data;
  const shown = all ? rows : preview;
  return (
    <section className="card">
      <header><h2>{t("skills")}</h2><span className="hint">{f.int(uses)} {t("uses")} · {f.int(rows.length)} {t("skillCount")}</span></header>
      {rows.length ? <>
        <ul className="legend"><li><i className="c1" />{t("skillTyped")}</li><li><i className="c3" />{t("skillAgent")}</li></ul>
        <div className="rank tools">{shown.map((r, k) => {
          const n = r.command + r.agent;
          return <Fragment key={r.name}>
            {k === 0 || shown[k - 1].source !== r.source ? <span className="grp">{t(SOURCE[r.source])}</span> : null}
            <span className="n" title={r.name}>{r.name}</span>
            <span className="t"><span className="b parts" style={{ width: `${(n / max) * 100}%` }} data-tip={tip(r.name, [["c1", t("skillTyped"), f.int(r.command)], ["c3", t("skillAgent"), f.int(r.agent)], ["neg", t("errors"), f.int(r.errors)], ["c0", t("lastUsed"), r.last ? f.dshort(r.last) : "—"]])}>
              {r.command ? <b className="c1" style={{ width: `${(r.command / n) * 100}%` }} /> : null}
              {r.agent ? <b className="c3" style={{ width: `${(r.agent / n) * 100}%` }} /> : null}
              {r.errors ? <i style={{ width: `max(2px, ${(r.errors / n) * 100}%)` }} /> : null}
            </span></span>
            <span className="val">{f.int(n)}<small>{f.int(r.sessions)} {t("sess").toLowerCase()}</small></span>
          </Fragment>;
        })}</div>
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
    <div className="grid half">
      <section className="card">
        <header>
          <div className="ttl"><h2>{t("rebuilt")}</h2>{sessionsLink}<Info label={t("howToRead")}>
            <p>{t("rbInfo")}</p>
            <ul>{rows.map(([c, label, def]) => <li key={c}><b>{label}</b>: {def}</li>)}</ul>
          </Info></div>
          <span className="hint">{f.int(count)}</span>
        </header>
        {count ? <div className="scroll"><table>
          <thead><tr><th /><th className="num">{t("count")}</th><th className="num">{t("rbTokens")}</th><th className="num">{t("rbExtra")}</th></tr></thead>
          <tbody>{rows.map(([c, label]) => (
            <tr key={c}>
              <th className="name">{label}</th>
              <td className="num">{f.int(r[c].n)}</td>
              <td className="num">{r[c].n ? f.cmp(r[c].tokens) : "—"}</td>
              <td className="num">{c === "start" || !r[c].n ? "—" : f.usd(r[c].extra)}</td>
            </tr>
          ))}</tbody>
        </table></div> : <Empty />}
      </section>
      <section className="card">
        <header><h2>{t("idleGap")}</h2><span className="hint">{t("rbIdle")}: {f.int(r.idle.n)}</span></header>
        {r.idle.n ? <Stats items={[
          { label: t("perBreak"), value: f.usd(r.idle.extra / r.idle.n), sub: t("onAverage") },
          { label: t("overHour"), value: f.pct(r.gaps[2] / r.idle.n), meter: [r.gaps[2] / r.idle.n, "c1"], sub: t("ofRebuilds") },
        ]} /> : null}
        {r.idle.n ? <div className="rank">{gaps.map((label, k) => [
          <span key={`n${k}`} className="n">{label}</span>,
          <span key={`t${k}`} className="t">{r.gaps[k] ? <span className="b" style={{ width: `${(r.gaps[k] / gmax) * 100}%` }} /> : null}</span>,
          <span key={`v${k}`} className="val">{f.int(r.gaps[k])}</span>,
        ])}</div> : <Empty />}
      </section>
    </div>
  );
}
