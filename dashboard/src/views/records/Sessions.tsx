import { effortColor } from "../../vm/colors.ts";
import type { CSSProperties } from "react";
import { Search } from "../../controls/Search.tsx";
import { NoMatch } from "../../shell/SpecialStates.tsx";
import { useDash } from "../../dash.ts";
import { mainLevel, type Fact, type SessionRow } from "../../model.ts";
import { useStyleColors } from "../../shell/styleColors.ts";
import type { SortKey } from "../../state.ts";
import { CostCell, Empty, tip, type TipRow } from "../../ui.tsx";
import { buildSessionsVM } from "../../vm/sessions.ts";
import { ActiveSessionScope } from "../../sessionScope.tsx";
import { SessionLink } from "../SessionDetail.tsx";
import "./records.css";

export function Sessions({ F, variant }: { F: Fact[]; variant: "console" | "donut" }) {
  const { M, S, t, L, f, filter, set, limit, more } = useDash();
  const colors = useStyleColors();
  const { rows, total } = buildSessionsVM(M, F, S, limit, filter);
  const sort = (key: SortKey) => set(S.sort === key ? { dir: S.dir === 1 ? -1 : 1 } : { sort: key, dir: -1 });
  const sorts = { start: t("start"), dur: t("dur"), turns: t("turns"), ctx: t("ctxPerReq"), out: t("out"), cost: t("cost") };
  const sortHead = (key: SortKey) => (
    <th scope="col" className="num" aria-sort={S.sort === key ? (S.dir === 1 ? "ascending" : "descending") : undefined}>
      <button type="button" onClick={() => sort(key)}>{sorts[key]}{S.sort === key && (S.dir === 1 ? " ↑" : " ↓")}</button>
    </th>
  );
  const when = (r: SessionRow) => filter.from === filter.to
    ? `${String(r.x.hour).padStart(2, "0")}:${String(r.x.min).padStart(2, "0")}`
    : f.startText(r.x);

  return (
    <div className={`${variant}-view`}>
      <section className={`card ${variant}-panel record-sessions`}>
        <header>
          <h2>{t("sessions")}</h2>
          {total || !S.q.trim() ? <span className="num">{f.int(rows.length)} / {f.int(total)} {t("shown")}</span> : null}
          <Search value={S.q} placeholder={t("search")} clearLabel={t("clear")} onChange={(q) => set({ q }, { replace: true })} />
          {variant === "donut" && (
            <div className="record-quick-sort" role="group">
              {(["cost", "out", "start"] as const).map((key) => (
                <button key={key} className="field" type="button" aria-pressed={S.sort === key} onClick={() => sort(key)}>
                  {key === "start" ? t("newest") : sorts[key]}{S.sort === key && (S.dir === 1 ? " ↑" : " ↓")}
                </button>
              ))}
            </div>
          )}
          <div className="record-row-sort">
            <select className="field" aria-label={t("sessions")} value={S.sort} onChange={(event) => sort(event.currentTarget.value as SortKey)}>
              {Object.entries(sorts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
            <button type="button" className="field" aria-label={sorts[S.sort]} onClick={() => sort(S.sort)}>{S.dir === 1 ? "↑" : "↓"}</button>
          </div>
        </header>
        <ActiveSessionScope />
        {total ? <table className={`${variant}-table record-table record-session-table`}>
          <thead><tr><th scope="col">{t("title")}</th><th scope="col">{t("project")}</th><th scope="col">{t("modelEffort")}</th>
            {sortHead("start")}{sortHead("dur")}{sortHead("turns")}{sortHead("ctx")}{sortHead("out")}{sortHead("cost")}</tr></thead>
          <tbody>{rows.map((r) => {
            const name = M.projects[r.x.p];
            const metadata = [
              M.providers.length > 1 ? M.providers[r.x.pr ?? 0] : "",
              M.machines.length > 1 ? M.machines[r.x.mc ?? 0] : "",
              r.x.subs.length ? L.nSubs(r.x.subs.length) : "",
              r.x.sdk ? "SDK" : "",
              r.lapses ? L.nLapses(r.lapses) : "",
            ].filter(Boolean).join(" · ");
            return (
              <tr key={r.s}>
                <th scope="row" className="record-title">
                  <SessionLink session={r.x} />
                  {metadata && <small title={metadata}>{metadata}</small>}
                </th>
                <td data-label={t("project")}>
                  <span className="record-project-name">
                    <i aria-hidden="true" className="record-project-dot" style={{ background: `var(${colors.projects[r.x.p] ?? "--proj-other"})` }} />
                    <button type="button" className="rowlink" onClick={() => set({ project: M.projectIds[r.x.p] })} title={name}>{name}</button>
                  </span>
                </td>
                <td data-label={t("modelEffort")}><ModelEffort row={r} /></td>
                <td className="num" data-label={t("start")}>{when(r)}</td>
                <td className="num" data-label={t("dur")}>{f.dur(r.x.dur)}</td>
                <td className="num" data-label={t("turns")}>{f.int(r.x.owner)}</td>
                <td className="num" data-label={t("ctxPerReq")}>{r.q ? f.cmp(r.ctx) : "—"}</td>
                <td className="num" data-label={t("out")}>{f.cmp(r.o)}</td>
                <td className="num" data-label={t("cost")}><CostCell r={r} /></td>
              </tr>
            );
          })}</tbody>
        </table> : S.q.trim() && !S.sessionsBy ? <NoMatch facts={F} /> : <Empty />}
        {total > limit && <button type="button" className="field record-session-more" onClick={more}>{t("more")}</button>}
      </section>
    </div>
  );
}

function ModelEffort({ row }: { row: SessionRow }) {
  const { M, t, f } = useDash();
  const colors = useStyleColors();
  const model = M.models[row.x.parent] ?? "";
  const { runs } = row.x;
  const level = runs.length ? M.efforts[mainLevel(runs)] : "";
  const caption = [model, level].filter(Boolean).join(" · ");
  const modelParts = row.mix.flatMap((value, index) => value > 0 ? [{ index, value }] : []);
  const output = modelParts.reduce((sum, part) => sum + part.value, 0);
  const requests = runs.reduce((sum, [, q]) => sum + q, 0);
  const mixTips = modelParts.flatMap(({ index, value }) => [
    { name: `${M.models[index]} · ${t("mainThread")}`, value: value - row.subMix[index] },
    { name: `${M.models[index]} · ${t("subs")}`, value: row.subMix[index] },
  ]).filter(({ value }) => value > 0).sort((a, b) => b.value - a.value);
  const meter = (token: string, width: number) => ({ "--c": `var(${token})`, width: `${width}%` }) as CSSProperties;
  return (
    <span className="record-model-effort">
      <span className="record-table-value" title={caption}>{caption}{runs.length > 1 && ` +${runs.length - 1}`}</span>
      {modelParts.length > 1 && (
        <span className="record-session-strip" tabIndex={0} data-tip={tip(t("out"), mixTips.map(({ name, value }): TipRow =>
          ["", name, `${f.cmp(value)} · ${f.pct(value / output)}`]))}>
          {modelParts.map(({ index, value }) => <i className="bar-fill" key={index} style={meter(colors.models[index] ?? "--prov-unknown", value / output * 100)} />)}
        </span>
      )}
      {runs.length > 1 && requests > 0 && (
        <span className="record-session-strip" tabIndex={0} data-tip={tip(t("effort"), runs.map(([effort, q]): TipRow =>
          ["", M.efforts[effort], `${f.int(q)} ${t("requests").toLowerCase()}`]))}>
          {runs.map(([effort, q], index) => <i className="bar-fill" key={index} style={meter(effortColor(effort), q / requests * 100)} />)}
        </span>
      )}
    </span>
  );
}
