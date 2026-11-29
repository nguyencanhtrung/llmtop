import "./activity-context.css";
import { useState } from "react";
import { useDash } from "../../dash.ts";
import { type Fact } from "../../model.ts";
import { buildContextVM, round5, TAIL, type ContextVM, type ReplayScope } from "../../vm/context.ts";
import { Delta, Empty, Kpi, Stats, tip, type TipRow } from "../../ui.tsx";

// Whether the auto-compact window suits the sessions: how compactions went, what reading the context cost by its size, and
// the same requests replayed with compaction at other points.

export function Context({ F, list }: { F: Fact[]; list: string[] }) {
  return F.length ? <ContextContent F={F} list={list} /> : <section className="card console-panel"><Empty /></section>;
}

function ContextContent({ F, list }: { F: Fact[]; list: string[] }) {
  const { M, filter, t, L, f } = useDash();
  const [scope, setScope] = useState<ReplayScope>("all");
  const data = buildContextVM(M, F, list, filter, scope);
  const { total, current, prior, series } = data;
  return (
    <div className="console-view ac-view ctx">
      <div className="console-kpis ac-kpis">
        <Kpi label={t("compactions")} value={f.int(current.count)} d={<Delta a={current.count} b={prior.count} side="none" />} series={series.count} />
        <Kpi label={t("compacting")} value={<>{f.usd(current.compacting)} <small>{L.ofCost(f.pct(total ? current.compacting / total : 0))}</small></>}
          d={<Delta a={current.compacting} b={prior.compacting} side="none" />} series={series.compacting} />
        <Kpi label={t("readingCtx")} value={<>{f.usd(current.reading)} <small>{L.ofCost(f.pct(total ? current.reading / total : 0))}</small></>}
          d={<Delta a={current.reading} b={prior.reading} side="none" />} series={series.reading} />
        <Kpi label={t("ctxPerReq")} value={data.reading.reqs ? f.cmp(data.reading.ctx) : "—"} d={t("onAverage")} series={[]} />
        <Kpi label={t("eachCosts")} value={data.compactions.count ? f.usd(data.compactions.sum + data.compactions.rb) : "—"}
          d={data.compactions.count ? L.eachSplit(f.usd(data.compactions.sum), f.usd(data.compactions.rb)).join(" · ") : null} series={[]} />
      </div>
      <div className="console-grid ac-grid">
        <Compactions data={data.compactions} />
        <Intervals data={data.compactions} />
      </div>
      <Reading data={data.reading} />
      <Replay data={data.replay} scope={scope} setScope={setScope} />
    </div>
  );
}

// How compactions went: what each kept and left to work with, the wait, what one cost, the sessions that ended right after
// one, and the stretch from each to the next by its order in the session.
function Compactions({ data }: { data: ContextVM["compactions"] }) {
  const { t, L, f } = useDash();
  const { parts: counts, fire, kept, wait, totalWait, sum, rb, soon } = data;
  const parts = [[counts[0], L.nAuto], [counts[1], L.nManual], [counts[2], L.nInSubs]] as const;
  const head = <header><h2>{t("compactions")}</h2><span className="hint">{parts.filter(([n]) => n).map(([n, l]) => l(f.int(n))).join(" · ")}</span></header>;
  if (!data.count) return <section className="card console-panel">{head}<Empty /></section>;
  return (
    <section className="card console-panel">
      {head}
      {fire && kept && kept < fire ? <>
        <ul className="legend"><li><i className="ac-req" />{t("keptAfter")}<b>{f.cmp(kept)}</b></li><li><i className="ac-work" />{t("roomToWork")}<b>{f.cmp(fire - kept)}</b></li></ul>
        <div className="gauge">
          <div className="track"><i className="ac-req" style={{ width: `${(kept / fire) * 100}%` }} /><i className="ac-work" style={{ flex: 1 }} /></div>
          <div className="ticks"><span style={{ left: 0 }}>0</span><span style={{ left: `${(kept / fire) * 100}%` }}>{f.cmp(kept)}</span><span style={{ left: "100%" }}>{L.compactsAt(f.cmp(fire))}</span></div>
        </div>
      </> : null}
      <Stats items={[
        { label: t("wait"), value: wait !== null ? `${Math.round(wait / 1000)} s` : "—", sub: wait !== null ? L.inAll(f.dur(totalWait / 60000)) : undefined },
        { label: t("eachCosts"), value: f.usd(sum + rb), sub: L.eachSplit(f.usd(sum), f.usd(rb)).map((s) => <span key={s} className="line">{s}</span>) },
        { label: t("endedSoon"), value: f.int(soon), sub: L.endedWithin(TAIL) },
      ]} />
    </section>
  );
}

function Intervals({ data }: { data: ContextVM["compactions"] }) {
  const { t, L, f } = useDash();
  return <section className="card console-panel">
    <header><h2>{t("inSession")}</h2></header>
    {data.mainCount ? <div className="ac-table-wrap"><table className="console-table ac-table">
      <thead><tr><th scope="col">{t("inSession")}</th><th scope="col" className="num">{t("compactions")}</th>
        <th scope="col" className="num">{t("keptCol")}</th><th scope="col" className="num">{t("reqsToNext")}</th>
        <th scope="col" className="num">{t("turnsToNext")}</th></tr></thead>
      <tbody>{data.intervals.map((g, k) => g.count ? <tr key={k}>
        <th className="name" scope="row">{L.nth[k]}</th>
        <td className="num" data-label={t("compactions")}>{f.int(g.count)}</td>
        <td className="num" data-label={t("keptCol")}>{cell(g.kept, f.cmp)}</td>
        <td className="num" data-label={t("reqsToNext")}>{cell(g.next, f.int)}</td>
        <td className="num" data-label={t("turnsToNext")}>{cell(g.turns, f.int)}</td>
      </tr> : null)}</tbody>
    </table></div> : <Empty />}
  </section>;
}
const cell = (v: number | null, fmt: (n: number) => string) => (v === null ? "—" : fmt(v));

// The cost of reading the context by the context each request carried: rows add up to the overview's cost of reading the
// context, a part the host charged with no request included.
function Reading({ data }: { data: ContextVM["reading"] }) {
  const { t, L, f } = useDash();
  const { E, n, b, q, cost, reqs, above, aboveQ, per, top, base, ctx } = data;
  const head = <header><h2>{t("readingCtx")}</h2><span className="hint">{t("byCtx")}</span></header>;
  if (!reqs) return <section className="card console-panel">{head}<Empty /></section>;
  const k = (v: number) => f.cmp(v).replace(/K$/, "");
  const label = (j: number) => (j === 0 ? L.under(f.cmp(E[0])) : j === n - 1 ? L.andOver(f.cmp(E[n - 2])) : `${f.cmp(E[j - 1]).endsWith("K") && f.cmp(E[j]).endsWith("K") ? k(E[j - 1]) : f.cmp(E[j - 1])}–${f.cmp(E[j])}`);
  return (
    <section className="card console-panel">
      {head}
      <Stats items={[
        { label: t("ctxPerReq"), value: f.cmp(ctx), sub: t("onAverage") },
        { label: L.above(f.cmp(300e3)), value: f.pct(cost ? above / cost : 0), sub: L.ofCostReqs(f.pct(aboveQ / reqs)) },
        ...(top >= 0 && base >= 0 && top !== base && per[base] ? [{ label: L.perReqAt(label(top)), value: f.times(per[top] / per[base]), sub: L.whatAt(label(base)) }] : []),
      ]} />
      <div className="ac-reading">
        {q.map((requests, j) => requests ? <div key={j} className="ac-reading-row">
          <b>{label(j)}</b>
          <div className="ac-reading-meter"><div className="ac-inline-bar"><i className="ac-req" style={{ width: percent(requests, reqs) }} /></div>
            <span className="num">{f.int(requests)} · {f.pct(requests / reqs)}</span></div>
          <div className="ac-reading-meter"><div className="ac-inline-bar"><i className="ac-cost" style={{ width: percent(b[j], cost) }} /></div>
            <span className="num">{f.usd(b[j])} · {f.pct(b[j] / (cost || 1))}</span></div>
          <span className="num" title={t("perReqCol")}>{f.usd3(per[j])}</span>
        </div> : null)}
        {b[n] >= cost * 0.005 ? <div className="ac-reading-total"><span>{t("noRequest")}</span><strong className="num">{f.usd(b[n])}</strong></div> : null}
        <div className="ac-reading-total"><b>{t("all")}</b><span className="num">{f.int(reqs)} · {f.usd(cost)} · {f.usd3(cost / reqs)} {t("perReqCol")}</span></div>
      </div>
      <ul className="legend"><li><i className="ac-req" />{t("requests")}</li><li><i className="ac-cost" />{t("cost")}</li></ul>
    </section>
  );
}

// The main threads replayed with compaction at each point, against the point it fires at now. A point within NEAR of now
// gives way to it; when the models in the filter fire at different points now, now has a row of its own.
const percent = (value: number, total: number) => `${value / (total || 1) * 100}%`;

function Replay({ data, scope, setScope }: { data: ContextVM["replay"]; scope: ReplayScope; setScope: (scope: ReplayScope) => void }) {
  const { t, L, f } = useDash();
  const { hasRows, recorded, recordedCost, P, shown, one, levels, base, max } = data;
  const kinds: [string, string][] = [["ac-cost", t("readingCtx")], ["ac-work", t("compacting")], ["ac-bad", t("rebuildIdle")]];
  const name = (x: (typeof shown)[number]) => (x.now ? (one ? f.cmp(round5(one)) : levels.map((v) => f.cmp(round5(v))).join(" · ")) : f.cmp(x.at));
  return (
    <section className="card console-panel">
      <header>
        <div className="ttl"><h2>{t("otherPoints")}</h2>
          <button type="button" className="est" data-tip={tip(t("estimate"), L.estNotes.map((s): TipRow => ["", s, ""]))}>{t("estimate")}</button></div>
        <div className="segs"><div className="seg" role="group">{(["all", "long"] as const).map((k) => <button key={k} aria-pressed={scope === k} onClick={() => setScope(k)}>{t(k === "all" ? "allSessions" : "long4")}</button>)}</div></div>
      </header>
      {hasRows ? <>
        <ul className="legend">{kinds.map(([c, n]) => <li key={c}><i className={c} />{n}</li>)}</ul>
        <div className="ac-table-wrap"><table className="console-table ac-table">
          <thead><tr><th>{t("compactsAtCol")}</th><th className="num">{t("compactions")}</th><th className="num">{t("sessCompacted")}</th>{kinds.slice(0, 2).map(([c, n]) => <th key={c} className="num">{n}</th>)}<th /><th className="num">{t("cost")}</th>{base ? <th className="num">{t("againstNow")}</th> : null}</tr></thead>
          <tbody>{shown.map((x) => {
            const d = base ? x.total - base.total : 0;
            const rowsTip: TipRow[] = [...kinds.map(([c, n], k): TipRow => [c, n, f.usd(x.parts[k])]), ...(x.now ? [["", t("recorded"), L.recordedVal(f.int(recorded), f.usd(recordedCost))] as TipRow] : [])];
            return <tr key={`${x.j}`} className={x.now ? "now" : ""} data-tip={tip(`${t("compactsAtCol")} ${name(x)}`, rowsTip)}>
              <th scope="row" className="lbl">{name(x)}{x.now ? <span className="chip">{t("now")}</span> : null}{!x.now && x.at === P.at(-1) ? <span className="sub">{t("byDefault")}</span> : null}</th>
              <td className="num" data-label={t("compactions")}>{f.int(x.n)}</td><td className="num" data-label={t("sessCompacted")}>{f.int(x.sess)}</td>
              {kinds.slice(0, 2).map(([c, n], k) => <td key={c} className="num" data-label={n}>{f.usd(x.parts[k])}</td>)}
              <td className="ac-bar-cell" data-label={t("cost")}><div className="ac-inline-bar" style={{ width: `${(x.total / max) * 100}%` }}>{x.parts.map((v, k) => <i key={k} className={kinds[k][0]} style={{ flex: v }} />)}</div></td>
              <td className="num" data-label={t("cost")}>{f.usd(x.total)}</td>
              {base ? <td className="num" data-label={t("againstNow")}>{x.now ? "—" : <span className={d < 0 ? "better" : d > 0 ? "worse" : ""}>{d < 0 ? "−" : "+"}{f.usd(Math.abs(d))}</span>}</td> : null}
            </tr>;
          })}</tbody>
        </table></div>
      </> : <Empty />}
    </section>
  );
}
