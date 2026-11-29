import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { BreakdownSessions, ProjectComparison } from "../Breakdown.tsx";
import { useDash } from "../../dash.ts";
import { type Fact } from "../../model.ts";
import { buildProjectsVM, projectValues, type ProjectColumn, type ProjectOrder, type ProjectSum, type ProjectsVM } from "../../vm/projects.ts";
import { projectMapHeight, squarify } from "../../treemap.ts";
import { Mag, MetricSeg, Swatch, tip } from "../../ui.tsx";

// Projects side by side: the share each takes of the chosen metric and how they compare.
// The project filter does not hide the others here; picking a project opens it in the overview.
export function Projects({ F }: { F: Fact[] }) {
  const { M, S, t, f, set, filter } = useDash();
  const [order, setOrder] = useState<ProjectOrder>({ k: "cost", dir: -1 });
  const open = (p: number) => set({ view: "overview", project: M.projects[p] });

  const { rows, all, most, items, total } = buildProjectsVM(M, F, S.metric, order);

  type Col = { k: ProjectColumn; label: string; cls: string; get: (r: ProjectSum) => number | string; show: (v: number) => ReactNode };
  const columns: Col[] = [
    { k: "last", label: t("lastActive"), cls: "o1", get: projectValues.last, show: () => null },
    { k: "sess", label: t("sess"), cls: "num", get: projectValues.sess, show: f.int },
    { k: "cost", label: t("cost"), cls: "num", get: projectValues.cost, show: f.usd },
    { k: "cps", label: t("costPerSess"), cls: "num o1", get: projectValues.cps, show: f.usd },
    { k: "dur", label: t("avgDur"), cls: "num o2", get: projectValues.dur, show: f.dur },
    { k: "turns", label: t("turnsPerSess"), cls: "num o2", get: projectValues.turns, show: f.dec },
    { k: "compact", label: t("compactPerSess"), cls: "num o2", get: projectValues.compact, show: f.dec },
    { k: "hit", label: t("cache"), cls: "num o2", get: projectValues.hit, show: f.pct },
    { k: "kloc", label: t("costPerKLines"), cls: "num o2", get: projectValues.kloc, show: f.usd },
  ];
  const sortBy = (k: ProjectOrder["k"]) => setOrder(order.k === k ? { k, dir: order.dir === 1 ? -1 : 1 } : { k, dir: k === "project" ? 1 : -1 });
  const th = (k: ProjectOrder["k"], label: string, cls: string) => (
    <th key={k} className={cls} aria-sort={order.k === k ? (order.dir > 0 ? "ascending" : "descending") : undefined}>
      <button onClick={() => sortBy(k)}>{label}{order.k === k ? (order.dir > 0 ? "\u00a0↑" : "\u00a0↓") : ""}</button>
    </th>
  );
  const bar = (c: Col, r: ProjectSum) => (c.k === "sess" || c.k === "cost" ? <Mag v={c.get(r) as number} max={most[c.k]}>{cell(c, r)}</Mag> : cell(c, r));
  const cell = (c: Col, r: ProjectSum) => {
    if (c.k === "last") return r.last ? f.startText(r.last) : "—";
    const v = c.get(r) as number;
    return Number.isFinite(v) ? c.show(v) : "—";
  };

  return (
    <div className="stack">
      <section className="card">
        <header><h2>{t("shareBy")}</h2><MetricSeg /></header>
        <ProjectComparison />
        <Treemap items={items} total={total} open={open} />
      </section>
      <section className="card">
        <div className="scroll"><table className="compare">
          <thead><tr>{th("project", t("project"), "")}{columns.map((c) => th(c.k, c.label, c.cls))}</tr></thead>
          <tbody>
            {rows.length ? rows.map((r) => (
              <tr key={r.p} className="go" aria-current={filter.project === r.p || undefined} onClick={() => open(r.p)}>
                <th className="name"><Swatch c={M.pColor(r.p)} /><button className="rowlink" onClick={(e) => { e.stopPropagation(); open(r.p); }}>{M.projects[r.p]}</button></th>
                {columns.map((c) => <td key={c.k} className={c.cls}>{c.k === "sess"
                  ? <BreakdownSessions project={M.projects[r.p]} count={f.int(r.n)}>{bar(c, r)}</BreakdownSessions>
                  : bar(c, r)}</td>)}
              </tr>
            )) : <tr><td colSpan={columns.length + 1} className="empty">{t("nodata")}</td></tr>}
          </tbody>
          {rows.length > 1 ? <tfoot><tr><th>{t("allProj")}</th>{columns.map((c) => <td key={c.k} className={c.cls}>{cell(c, all)}</td>)}</tr></tfoot> : null}
        </table></div>
      </section>
    </div>
  );
}

// Each project as a rectangle sized by the chosen metric; small ones keep their name in the tooltip.
function Treemap({ items, total, open }: Pick<ProjectsVM, "items" | "total"> & { open: (p: number) => void }) {
  const { M, S, t, f } = useDash();
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = box.current!, ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el); setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const h = projectMapHeight(w);
  const rects = squarify(items.map((x) => x.v), { x: 0, y: 0, w, h });
  return (
    <div className="tree" ref={box} style={{ height: items.length ? h : "auto" }}>
      {!items.length ? <div className="empty">{t("nodata")}</div> : w ? items.map((x, k) => {
        const r = rects[k], c = M.pColor(x.p), name = M.projects[x.p], text = `${f.fmt(S.metric, x.v)} · ${f.pct(x.v / total)}`;
        const label = r.w > 84 && r.h > 46;
        // A tile thinner than its own border cannot be seen or clicked; the table below still lists the project.
        if (r.w < 4 || r.h < 4) return null;
        return (
          <button key={x.p} className={`tile ${c}`} style={{ left: r.x, top: r.y, width: r.w, height: r.h, borderRadius: Math.min(10, r.w / 3, r.h / 3), padding: label ? undefined : 0 }}
            aria-label={`${name}: ${text}`} data-tip={label ? undefined : tip(name, [[c, t(S.metric), text]])} onClick={() => open(x.p)}>
            {label ? <><b>{name}</b><span>{text}</span></> : null}
          </button>
        );
      }) : null}
    </div>
  );
}
