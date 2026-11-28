import { useState } from "react";
import { useDash } from "../../dash.ts";
import { type Fact } from "../../model.ts";
import { buildContextVM, round5, TAIL, type ContextVM, type ReplayScope } from "../../vm/context.ts";
import { Delta, Empty, Kpi, Stats, tip, type TipRow } from "../../ui.tsx";

// Whether the auto-compact window suits the sessions: how compactions went, what reading the context cost by its size, and
// the same requests replayed with compaction at other points.

export function Context({ F, list }: { F: Fact[]; list: string[] }) {
  return F.length ? <ContextContent F={F} list={list} /> : <section className="card"><Empty /></section>;
}

function ContextContent({ F, list }: { F: Fact[]; list: string[] }) {
  const { M, filter, t, L, f } = useDash();
  const [scope, setScope] = useState<ReplayScope>("all");
  const data = buildContextVM(M, F, list, filter, scope);
  const { total, current, prior, series } = data;
  return (
    <div className="stack ctx">
      <div className="grid kpis">
        <Kpi label={t("compactions")} value={f.int(current.count)} d={<Delta a={current.count} b={prior.count} side="none" />} series={series.count} />
        <Kpi label={t("compacting")} value={<>{f.usd(current.compacting)} <small>{L.ofCost(f.pct(total ? current.compacting / total : 0))}</small></>}
          d={<Delta a={current.compacting} b={prior.compacting} side="none" />} series={series.compacting} />
        <Kpi label={t("readingCtx")} value={<>{f.usd(current.reading)} <small>{L.ofCost(f.pct(total ? current.reading / total : 0))}</small></>}
          d={<Delta a={current.reading} b={prior.reading} side="none" />} series={series.reading} />
      </div>
      <div className="grid half">
        <Compactions data={data.compactions} />
        <Reading data={data.reading} />
      </div>
      <Replay data={data.replay} scope={scope} setScope={setScope} />
    </div>
  );
}

// How compactions went: what each kept and left to work with, the wait, what one cost, the sessions that ended right after
// one, and the stretch from each to the next by its order in the session.
function Compactions({ data }: { data: ContextVM["compactions"] }) {
  const { t, L, f } = useDash();
  const { parts: counts, fire, kept, wait, totalWait, sum, rb, soon, intervals } = data;
  const parts = [[counts[0], L.nAuto], [counts[1], L.nManual], [counts[2], L.nInSubs]] as const;
  const head = <header><h2>{t("compactions")}</h2><span className="hint">{parts.filter(([n]) => n).map(([n, l]) => l(f.int(n))).join(" · ")}</span></header>;
  if (!data.count) return <section className="card">{head}<Empty /></section>;
  return (
    <section className="card">
      {head}
      {fire && kept && kept < fire ? <>
        <ul className="legend"><li><i className="c0" />{t("keptAfter")}<b>{f.cmp(kept)}</b></li><li><i className="c1" />{t("roomToWork")}<b>{f.cmp(fire - kept)}</b></li></ul>
        <div className="gauge">
          <div className="track"><i className="c0" style={{ width: `${(kept / fire) * 100}%` }} /><i className="c1" style={{ flex: 1 }} /></div>
          <div className="ticks"><span style={{ left: 0 }}>0</span><span style={{ left: `${(kept / fire) * 100}%` }}>{f.cmp(kept)}</span><span style={{ left: "100%" }}>{L.compactsAt(f.cmp(fire))}</span></div>
        </div>
      </> : null}
      <Stats items={[
        { label: t("wait"), value: wait !== null ? `${Math.round(wait / 1000)} s` : "—", sub: wait !== null ? L.inAll(f.dur(totalWait / 60000)) : undefined },
        { label: t("eachCosts"), value: f.usd(sum + rb), sub: L.eachSplit(f.usd(sum), f.usd(rb)).map((s) => <span key={s} className="line">{s}</span>) },
        { label: t("endedSoon"), value: f.int(soon), sub: L.endedWithin(TAIL) },
      ]} />
      {data.mainCount ? <div className="scroll"><table>
        <thead><tr><th>{t("inSession")}</th><th className="num">{t("compactions")}</th><th className="num o1">{t("keptCol")}</th><th className="num">{t("reqsToNext")}</th><th className="num">{t("turnsToNext")}</th></tr></thead>
        <tbody>{intervals.map((g, k) => g.count ? <tr key={k}>
          <td className="name">{L.nth[k]}</td><td className="num">{f.int(g.count)}</td><td className="num o1">{cell(g.kept, f.cmp)}</td>
          <td className="num">{cell(g.next, f.int)}</td><td className="num">{cell(g.turns, f.int)}</td>
        </tr> : null)}</tbody>
      </table></div> : null}
    </section>
  );
}
const cell = (v: number | null, fmt: (n: number) => string) => (v === null ? "—" : fmt(v));

// The cost of reading the context by the context each request carried: rows add up to the overview's cost of reading the
// context, a part the host charged with no request included.
function Reading({ data }: { data: ContextVM["reading"] }) {
  const { t, L, f } = useDash();
  const { E, n, b, q, cost, reqs, above, aboveQ, per, top, base, ctx, max } = data;
  const head = <header><h2>{t("readingCtx")}</h2><span className="hint">{t("byCtx")}</span></header>;
  if (!reqs) return <section className="card">{head}<Empty /></section>;
  const k = (v: number) => f.cmp(v).replace(/K$/, "");
  const label = (j: number) => (j === 0 ? L.under(f.cmp(E[0])) : j === n - 1 ? L.andOver(f.cmp(E[n - 2])) : `${f.cmp(E[j - 1]).endsWith("K") && f.cmp(E[j]).endsWith("K") ? k(E[j - 1]) : f.cmp(E[j - 1])}–${f.cmp(E[j])}`);
  return (
    <section className="card">
      {head}
      <Stats items={[
        { label: t("ctxPerReq"), value: f.cmp(ctx), sub: t("onAverage") },
        { label: L.above(f.cmp(300e3)), value: f.pct(cost ? above / cost : 0), sub: L.ofCostReqs(f.pct(aboveQ / reqs)) },
        ...(top >= 0 && base >= 0 && top !== base && per[base] ? [{ label: L.perReqAt(label(top)), value: f.times(per[top] / per[base]), sub: L.whatAt(label(base)) }] : []),
      ]} />
      <div className="scroll"><table>
        <thead><tr><th>{t("ctxCol")}</th><th className="cell-bar" /><th className="num o1">{t("requests")}</th><th className="num">{t("cost")}</th><th className="num">{t("perReqCol")}</th></tr></thead>
        <tbody>
          {q.map((v, j) => (v ? <tr key={j}>
            <td className="name">{label(j)}</td><td className="cell-bar"><span className="bar1" style={{ width: `${max ? (b[j] / max) * 100 : 0}%` }} /></td>
            <td className="num o1">{f.int(v)}</td><td className="num">{f.usd(b[j])}</td><td className="num"><b>{f.usd3(per[j])}</b></td>
          </tr> : null))}
          {b[n] >= cost * 0.005 ? <tr><td className="name">{t("noRequest")}</td><td className="cell-bar" /><td className="num o1">—</td><td className="num">{f.usd(b[n])}</td><td className="num">—</td></tr> : null}
        </tbody>
        <tfoot><tr><td>{t("all")}</td><td /><td className="num o1">{f.int(reqs)}</td><td className="num">{f.usd(cost)}</td><td className="num">{f.usd3(cost / reqs)}</td></tr></tfoot>
      </table></div>
    </section>
  );
}

// The main threads replayed with compaction at each point, against the point it fires at now. A point within NEAR of now
// gives way to it; when the models in the filter fire at different points now, now has a row of its own.
function Replay({ data, scope, setScope }: { data: ContextVM["replay"]; scope: ReplayScope; setScope: (scope: ReplayScope) => void }) {
  const { t, L, f } = useDash();
  const { hasRows, recorded, recordedCost, P, shown, one, levels, base, max } = data;
  const kinds: [string, string][] = [["ck0", t("readingCtx")], ["ck1", t("compacting")], ["ck2", t("rebuildIdle")]];
  const name = (x: (typeof shown)[number]) => (x.now ? (one ? f.cmp(round5(one)) : levels.map((v) => f.cmp(round5(v))).join(" · ")) : f.cmp(x.at));
  return (
    <section className="card">
      <header>
        <div className="ttl"><h2>{t("otherPoints")}</h2>
          <button type="button" className="est" data-tip={tip(t("estimate"), L.estNotes.map((s): TipRow => ["", s, ""]))}>{t("estimate")}</button></div>
        <div className="segs"><div className="seg" role="group">{(["all", "long"] as const).map((k) => <button key={k} aria-pressed={scope === k} onClick={() => setScope(k)}>{t(k === "all" ? "allSessions" : "long4")}</button>)}</div></div>
      </header>
      {hasRows ? <>
        <ul className="legend">{kinds.map(([c, n]) => <li key={c}><i className={c} />{n}</li>)}</ul>
        <div className="scroll"><table>
          <thead><tr><th>{t("compactsAtCol")}</th><th className="num">{t("compactions")}</th><th className="num o2">{t("sessCompacted")}</th><th className="cell-bar o1" /><th className="num">{t("cost")}</th>{base ? <th className="num">{t("againstNow")}</th> : null}</tr></thead>
          <tbody>{shown.map((x) => {
            const d = base ? x.total - base.total : 0;
            const rowsTip: TipRow[] = [...kinds.map(([c, n], k): TipRow => [c, n, f.usd(x.parts[k])]), ...(x.now ? [["", t("recorded"), L.recordedVal(f.int(recorded), f.usd(recordedCost))] as TipRow] : [])];
            return <tr key={`${x.j}`} className={x.now ? "now" : ""} data-tip={tip(`${t("compactsAtCol")} ${name(x)}`, rowsTip)}>
              <td className="lbl">{name(x)}{x.now ? <span className="chip">{t("now")}</span> : null}{!x.now && x.at === P.at(-1) ? <span className="sub">{t("byDefault")}</span> : null}</td>
              <td className="num">{f.int(x.n)}</td><td className="num o2">{f.int(x.sess)}</td>
              <td className="cell-bar o1"><div className="split kinds" style={{ width: `${(x.total / max) * 100}%` }}>{x.parts.map((v, k) => <i key={k} className={kinds[k][0]} style={{ flex: v }} />)}</div></td>
              <td className="num">{f.usd(x.total)}</td>
              {base ? <td className="num">{x.now ? "—" : <span className={d < 0 ? "better" : d > 0 ? "worse" : ""}>{d < 0 ? "−" : "+"}{f.usd(Math.abs(d))}</span>}</td> : null}
            </tr>;
          })}</tbody>
        </table></div>
      </> : <Empty />}
    </section>
  );
}
