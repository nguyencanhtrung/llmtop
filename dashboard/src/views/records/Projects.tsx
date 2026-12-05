import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { BreakdownSessions, ProjectComparison } from "../Breakdown.tsx";
import { useDash } from "../../dash.ts";
import { days, type Fact } from "../../model.ts";
import { useStyleColors } from "../../shell/styleColors.ts";
import { projectMapHeight, squarify } from "../../treemap.ts";
import { Empty, MetricSeg, Spark, tip } from "../../ui.tsx";
import { buildProjectsVM, projectValues, type ProjectColumn, type ProjectOrder, type ProjectSum, type ProjectsVM } from "../../vm/projects.ts";
import "./records.css";

export function Projects({ F, variant }: { F: Fact[]; variant: "console" | "donut" }) {
  const { M, S, t, f, set, filter } = useDash();
  const colors = useStyleColors();
  const [order, setOrder] = useState<ProjectOrder>({ k: "cost", dir: -1 });
  const { rows, all, items, total, trends } = buildProjectsVM(M, F, S.metric, order, days(filter.from, filter.to));
  const open = (p: number) => set({ view: "overview", project: M.projectIds[p] });
  const columns: { key: ProjectColumn; label: string; format: (value: number) => string }[] = [
    { key: "cost", label: t("cost"), format: f.usd },
    { key: "sess", label: t("sess"), format: f.int },
    { key: "cps", label: t("costPerSess"), format: f.usd },
    { key: "dur", label: t("avgDur"), format: f.dur },
    { key: "turns", label: t("turnsPerSess"), format: f.dec },
    { key: "hit", label: t("cache"), format: f.pct },
    { key: "compact", label: t("compactPerSess"), format: f.dec },
    { key: "kloc", label: t("costPerKLines"), format: f.usd },
    { key: "last", label: t("lastActive"), format: f.int },
  ];
  const sortBy = (k: ProjectOrder["k"]) => setOrder({ k, dir: k === order.k ? (order.dir === 1 ? -1 : 1) : k === "project" ? 1 : -1 });
  const sortHead = (k: ProjectOrder["k"], label: string) => (
    <th key={k} scope="col" className={k === "project" ? undefined : "num"} aria-sort={k === order.k ? (order.dir === 1 ? "ascending" : "descending") : undefined}>
      <button type="button" onClick={() => sortBy(k)}>{label}{k === order.k && (order.dir === 1 ? " ↑" : " ↓")}</button>
    </th>
  );
  const cells = (r: ProjectSum, project?: number) => columns.map(({ key, label, format }) => {
    const raw = projectValues[key](r);
    const share = f.pct(all.tt.c > 0 ? r.tt.c / all.tt.c : 0);
    const value = key === "last" ? (r.last ? f.startText(r.last) : "—") :
      typeof raw === "number" && Number.isFinite(raw) ? format(raw) : "—";
    return (
      <Fragment key={key}>
        <td className="num" data-label={label}>
          {key === "sess" && project !== undefined
            ? <BreakdownSessions project={project} count={value}>{value}</BreakdownSessions>
            : <span className="record-table-value" title={value}>{value}</span>}
          {key === "cost" && variant === "console" && <span className="record-project-share">{share}</span>}
        </td>
        {key === "cost" && variant === "donut" && <td className="num" data-label={t("share")}>{share}</td>}
      </Fragment>
    );
  });

  return (
    <div className={`${variant}-view`}>
      <section className={`card ${variant}-panel record-projects`}>
        <header><h2>{t("shareBy")}</h2><MetricSeg /></header>
        <ProjectComparison />
        {items.length ? <ProjectMap items={items} total={total} open={open} variant={variant} /> : <Empty />}
      </section>
      <section className={`card ${variant}-panel record-projects`}>
        <header>
          <h2>{t("allProj")}</h2>
          <span className="num">{f.int(rows.length)} {t("projects").toLowerCase()}</span>
          <div className="record-row-sort">
            <select className="field" aria-label={t("projects")} value={order.k}
              onChange={(event) => sortBy(event.currentTarget.value as ProjectOrder["k"])}>
              <option value="project">{t("project")}</option>
              {columns.map(({ key, label }) => <option key={key} value={key}>{label}</option>)}
            </select>
            <button type="button" className="field" aria-label={columns.find(({ key }) => key === order.k)?.label ?? t("project")}
              onClick={() => sortBy(order.k)}>{order.dir === 1 ? "↑" : "↓"}</button>
          </div>
        </header>
        {rows.length ? <table className={`${variant}-table record-table compact-metrics`}>
          <thead><tr>{sortHead("project", t("project"))}{columns.map(({ key, label }) => (
            <Fragment key={key}>{sortHead(key, label)}{key === "cost" && variant === "donut" && <th scope="col" className="num">{t("share")}</th>}</Fragment>
          ))}<th scope="col" className="num">{t("trend")}</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.p} aria-current={filter.project === r.p || undefined}>
              <th scope="row" className="record-title">
                <i aria-hidden="true" className="record-project-dot" style={{ background: `var(${colors.projects[r.p] ?? "--proj-other"})` }} />
                <button type="button" className="rowlink" onClick={() => open(r.p)} title={M.projects[r.p]}>{M.projects[r.p]}</button>
              </th>
              {cells(r, r.p)}
              <td className="record-project-trend" data-label={t("trend")}><Spark values={trends.get(r.p) ?? []} /></td>
            </tr>
          ))}</tbody>
          {rows.length > 1 && <tfoot><tr><th scope="row" className="record-title">{t("allProj")}</th>{cells(all)}<td className="record-project-trend" /></tr></tfoot>}
        </table> : <Empty />}
      </section>
    </div>
  );
}

function ProjectMap({ items, total, open, variant }: Pick<ProjectsVM, "items" | "total"> & { open: (p: number) => void; variant: "console" | "donut" }) {
  const { M, S, t, f } = useDash();
  const colors = useStyleColors();
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const resize = () => setWidth(el.clientWidth);
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    resize();
    return () => observer.disconnect();
  }, []);

  const mobile = innerWidth < 640;
  const grid = mobile && variant === "donut";
  const others = mobile ? items.filter(({ p }) => colors.projects[p] === "--proj-other") : [];
  const blocks = others.length
    ? [...items.filter(({ p }) => colors.projects[p] !== "--proj-other"), { p: -1, v: others.reduce((sum, item) => sum + item.v, 0) }]
    : items;
  const height = mobile ? width * 0.72 : projectMapHeight(width);
  const bounds = squarify(blocks.map(({ v }) => v), { x: 0, y: 0, w: width, h: height });

  return (
    <div className="record-project-map" ref={box} style={grid ? undefined : { height }}>
      {blocks.map(({ p, v }, i) => {
        const rect = bounds[i];
        if (!grid && (rect.w <= 8 || rect.h <= 8)) return null;
        const name = p >= 0 ? M.projects[p] : `${t("other")} (${f.int(others.length)})`;
        const percent = f.pct(v / total);
        const value = `${f.fmt(S.metric, v)} · ${percent}`;
        const token = colors.projects[p] ?? "--proj-other";
        const style = { ...(!grid && { left: rect.x, top: rect.y, width: rect.w, height: rect.h }),
          background: `var(${token})`, color: `var(${colors.projectInk[p] ?? "--proj-ink-other"})` };
        const Tile = p >= 0 && (!mobile || grid || (rect.w >= 44 && rect.h >= 44)) ? "button" : "div";
        return (
          <Tile key={p} className="record-project-tile" style={style} aria-label={`${name}: ${value}`}
            data-tip={tip(name, [[token, t(S.metric), value]])}
            type={Tile === "button" ? "button" : undefined} onClick={Tile === "button" ? () => open(p) : undefined} tabIndex={Tile === "div" ? 0 : undefined}>
            {(grid || (rect.w > 84 && rect.h >= 60)) && <><strong>{name}</strong><span className="num">{percent}</span></>}
          </Tile>
        );
      })}
    </div>
  );
}
