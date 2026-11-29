import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { useDash } from "../../dash.ts";
import { days, type Fact } from "../../model.ts";
import { useStyleColors } from "../../shell/styleColors.ts";
import { squarify } from "../../treemap.ts";
import { Empty, MetricSeg, Spark, tip } from "../../ui.tsx";
import { buildProjectsVM, projectValues, type ProjectColumn, type ProjectOrder, type ProjectSum, type ProjectsVM } from "../../vm/projects.ts";
import "./records.css";

export function Projects({ F, variant }: { F: Fact[]; variant: "console" | "donut" }) {
  const { M, S, t, f, set, filter } = useDash();
  const colors = useStyleColors();
  const [order, setOrder] = useState<ProjectOrder>({ k: "cost", dir: -1 });
  const { rows, all, items, total, trends } = buildProjectsVM(M, F, S.metric, order, days(filter.from, filter.to));
  const open = (p: number) => set({ view: "overview", project: M.projects[p] });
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
    <th key={k} scope="col" aria-sort={k === order.k ? (order.dir === 1 ? "ascending" : "descending") : undefined}>
      <button type="button" onClick={() => sortBy(k)}>{label}{k === order.k && (order.dir === 1 ? " ↑" : " ↓")}</button>
    </th>
  );
  const cells = (r: ProjectSum) => columns.map(({ key, label, format }) => {
    const raw = projectValues[key](r);
    const share = f.pct(all.tt.c > 0 ? r.tt.c / all.tt.c : 0);
    const value = key === "last" ? (r.last ? f.startText(r.last) : "—") :
      typeof raw === "number" && Number.isFinite(raw) ? format(raw) : "—";
    return (
      <Fragment key={key}>
        <td className="num" data-label={label}>
          <span className="record-table-value" title={value}>{value}</span>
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
            <Fragment key={key}>{sortHead(key, label)}{key === "cost" && variant === "donut" && <th scope="col">{t("share")}</th>}</Fragment>
          ))}<th scope="col">{t("trend")}</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.p}>
              <th scope="row" className="record-title">
                <i aria-hidden="true" className="record-project-dot" style={{ background: `var(${colors.projects[r.p] ?? "--proj-other"})` }} />
                <button type="button" className="rowlink" onClick={() => open(r.p)} title={M.projects[r.p]}>{M.projects[r.p]}</button>
              </th>
              {cells(r)}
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

  const leading = items.filter(({ p }) => colors.projects[p] !== "--proj-other");
  const others = items.filter(({ p }) => colors.projects[p] === "--proj-other");
  const blocks = others.length
    ? [...leading, { p: -1, v: others.reduce((sum, item) => sum + item.v, 0) }]
    : leading;
  const height = width * (width < 640 ? 0.72 : variant === "donut" ? 0.28 : 0.24);
  const bounds = squarify(blocks.map(({ v }) => v), { x: 0, y: 0, w: width, h: height });

  return (
    <div className="record-project-map" ref={box} style={{ height }}>
      {blocks.map(({ p, v }, i) => {
        const active = p >= 0;
        const rect = bounds[i];
        if (!rect.w || !rect.h) return null;
        const name = active ? M.projects[p] : `${t("other")} (${f.int(others.length)})`;
        const percent = f.pct(v / total);
        const label = `${f.fmt(S.metric, v)} · ${percent}`;
        const style = { left: rect.x, top: rect.y, width: rect.w, height: rect.h,
          background: `var(${active ? colors.projects[p] : "--proj-other"})`,
          color: `var(${active ? colors.projectInk[p] : "--proj-ink-other"})` };
        const content = <><strong>{name}</strong><span className="num">{percent}</span></>;
        const about = tip(name, [["", t(S.metric), label]]);
        return active && (variant === "donut" || width >= 640 || (rect.w >= 44 && rect.h >= 44))
          ? <button type="button" key={p} className="record-project-tile" style={style} title={name} data-tip={about} onClick={() => open(p)}>{content}</button>
          : <div key={p} className="record-project-tile" style={style} tabIndex={0} title={name} data-tip={about}>{content}</div>;
      })}
    </div>
  );
}
