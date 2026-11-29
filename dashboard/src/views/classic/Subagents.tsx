import { RelatedSessions } from "../../sessionScope.tsx";
import { useDash } from "../../dash.ts";
import { buildSubagentsVM } from "../../vm/subagents.ts";
import type { Fact } from "../../model.ts";
import { Empty, Legend, Mix, Stats, tip, type TipRow } from "../../ui.tsx";

// The subagent story: how much of each model's output subagents wrote, which models each parent model's subagents
// ran on, the subagent types, and the effort they ran at, which is often not the parent's.
export function Subagents({ F }: { F: Fact[] }) {
  const { M, filter, t, L, f } = useDash();
  const { all, per, subs, routes, types, subOut, models, subLv, moved, subCost, lo, hi, ranked, subEff } = buildSubagentsVM(M, F, filter.model);
  if (!per.length) return <section className="card"><Empty /></section>;
  const legend = models.map((m) => ({ n: M.models[m], c: M.mColor(m) }));
  return (
    <div className="stack">
      <div className="grid half">
        <section className="card">
          <header><h2>{t("mainVsSub")}</h2><RelatedSessions F={F} scope="subagent" /><span className="hint">{t("out")}</span></header>
          <ul className="legend"><li><i className="c0" />{t("mainThread")}<b>{f.pct(1 - subOut / (all.o || 1))}</b></li><li><i className="csub" />{t("subs")}<b>{f.pct(subOut / (all.o || 1))}</b></li></ul>
          <div className="rows total">{per.map((r) => {
            const main = r.tt.o - r.sub, w = (v: number) => `${(v / (r.tt.o || 1)) * 100}%`;
            return [
              <span key={`n${r.m}`} className="n">{r.n}</span>,
              <span key={`b${r.m}`} className="split" style={{ margin: 0 }}>
                {main ? <i className="c0" style={{ width: w(main) }} data-tip={tip(r.n, [["c0", t("mainThread"), f.cmp(main)]])}>{main / r.tt.o >= 0.14 ? f.pct(main / r.tt.o) : ""}</i> : null}
                {r.sub ? <i className="csub" style={{ width: w(r.sub) }} data-tip={tip(r.n, [["csub", t("subs"), f.cmp(r.sub)]])}>{r.sub / r.tt.o >= 0.14 ? f.pct(r.sub / r.tt.o) : ""}</i> : null}
              </span>,
              <span key={`o${r.m}`} className="num">{f.cmp(r.tt.o)}</span>,
            ];
          })}</div>
        </section>
        <section className="card">
          <header><h2>{t("routedTitle")}</h2><span className="hint">{f.int(subs.length)} {t("subs").toLowerCase()}</span></header>
          {subs.length ? <Stats items={[
            { label: t("otherModel"), value: f.pct(moved / subs.length), meter: [moved / subs.length, "csub"], sub: t("ofSubagents") },
            { label: t("subCost"), value: f.pct(subCost / (all.c || 1)), meter: [subCost / (all.c || 1), "csub"], sub: L.ofAllCost(f.usd(subCost)) },
          ]} /> : null}
          <Legend groups={legend} metric="sess" />
          {routes.length ? <div className="rows">{routes.map((r) => {
            const sum = r.row.reduce((a, b) => a + b, 0);
            return [
              <span key={`n${r.p}`} className="n">{r.n}</span>,
              <span key={`b${r.p}`} className="split" style={{ margin: 0 }}>{r.row.map((v, m) => (v ? <i key={m} className={M.mColor(m)} style={{ width: `${(v / sum) * 100}%` }} data-tip={tip(L.spawnedOn(r.n, M.models[m]), [[M.mColor(m), t("subs"), f.int(v)]])}>{v / sum >= 0.1 ? f.int(v) : ""}</i> : null))}</span>,
            ];
          })}</div> : <Empty />}
        </section>
      </div>
      <div className="grid half">
        <section className="card">
          <header><h2>{t("subTypes")}</h2><Legend groups={legend} metric="sess" style={{ margin: 0 }} /></header>
          {types.length ? <div className="scroll"><table>
            <thead><tr><th>{t("subs")}</th><th className="num">{t("count")}</th><th>{t("ranOn")}</th><th className="num">{t("out")}</th></tr></thead>
            <tbody>{types.map((r) => (
              <tr key={r.n}><th className="name">{r.n}</th><td className="num">{r.count}</td><td><Mix arr={r.mix} className="mix wide" style={{ width: 160, marginTop: 6 }} tip={tip(r.n, r.mix.map((v, m): TipRow => [M.mColor(m), M.models[m], `${f.int(v)} · ${f.pct(v / (r.count || 1))}`]).filter((_, m) => r.mix[m]))} /></td><td className="num">{f.cmp(r.o)}</td></tr>
            ))}</tbody>
          </table></div> : <Empty />}
        </section>
        <section className="card">
          <header><h2>{t("subEffort")}</h2><span className="hint">{t("requests").toLowerCase()}</span></header>
          {ranked ? <Stats items={[
            { label: t("belowMain"), value: f.pct(lo / ranked), meter: [lo / ranked, "v1"], sub: t("ofSubReq") },
            { label: t("aboveMain"), value: f.pct(hi / ranked), meter: [hi / ranked, "v3"], sub: t("ofSubReq") },
          ]} /> : null}
          {subEff.length ? <>
            <Legend groups={subLv.map((e) => ({ n: M.efforts[e], c: "v" + e }))} metric="sess" />
            <div className="rows">{subEff.map((r) => {
              const sum = r.c.reduce((a, b) => a + b, 0);
              return [
                <span key={`n${r.m}`} className="n">{r.n}</span>,
                <span key={`b${r.m}`} className="split" style={{ margin: 0 }}>{r.c.map((v, k) => (v ? <i key={k} className={`v${subLv[k]}`} style={{ width: `${(v / sum) * 100}%` }} data-tip={tip(r.n + " · " + M.efforts[subLv[k]], [["v" + subLv[k], t("requests"), f.int(v) + " · " + f.pct(v / sum)]])}>{v / sum >= 0.12 ? f.pct(v / sum) : ""}</i> : null))}</span>,
              ];
            })}</div>
          </> : <Empty />}
        </section>
      </div>
    </div>
  );
}
