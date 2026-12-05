import type { ReactNode } from "react";
import { useDash } from "../dash.ts";
import { toUrl, type UrlState } from "../state.ts";
import type { ContextVM } from "../vm/context.ts";
import "./breakdown.css";

type Breakdown = { project: number; count: string } | { model: string; provider?: string };

export function CompactionRequestContext({ data }: { data: ContextVM["compactions"]["adjacent"] }) {
  const { t, L, f } = useDash();
  if (!data) return null;
  const max = Math.max(data.before, data.after, 1);
  const rows = [["contextBeforeCompaction", data.before], ["contextAfterCompaction", data.after]] as const;
  return <div className="compaction-request-context">
    <p className="hint">{L.compactionRequestContext(f.int(data.count))}</p>
    <dl>
      {rows.map(([label, value]) => <div key={label}>
        <dt>{t(label)}</dt>
        <dd className="num" title={f.int(value)}>{f.cmp(value)}</dd>
        <span className="compaction-request-track" aria-hidden="true"><i style={{ width: `${value / max * 100}%` }} /></span>
      </div>)}
    </dl>
  </div>;
}

export function useCompactionWaitStat({ wait, totalWait, timedCount, count }: ContextVM["compactions"]) {
  const { t, L, f } = useDash();
  const label = t("wait");
  if (wait === null) return { label, value: "—", sub: t("waitUnavailable") };
  const seconds = (ms: number) => `${f.int(ms / 1000)} s`;
  const total = L.inAll(totalWait < 60_000 ? seconds(totalWait) : f.dur(totalWait / 60_000));
  const sub = timedCount < count ? `${total} · ${L.waitCoverage(f.int(timedCount), f.int(count))}` : total;
  return { label, value: seconds(wait), sub };
}

export function BreakdownSessions({ children, detail, ...breakdown }: Breakdown & { children: ReactNode; detail?: string }) {
  const { M, S, t, set } = useDash();
  const isProject = "project" in breakdown;
  const name = isProject ? M.projects[breakdown.project] : breakdown.model;
  const scope = isProject ? { project: M.projectIds[breakdown.project] } : breakdown;
  const patch: Partial<UrlState> = { ...scope, view: "sessions", q: "", sessionsBy: "" };
  const label = `${t("viewSessions")} · ${name}`;
  return (
    <a className={isProject ? "breakdown-count" : "breakdown-bar"} href={toUrl({ ...S, ...patch })}
      aria-label={isProject ? `${breakdown.count} · ${label}` : label} title={label} data-tip={detail}
      onClick={(event) => {
        event.stopPropagation();
        if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        set(patch);
      }}>{children}</a>
  );
}

export function ProjectComparison() {
  const { M, filter, t } = useDash();
  const project = M.projects[filter.project];
  if (!project) return null;
  return (
    <p className="hint breakdown-note">
      {t("projectComparison")} · {t("selectedProject")} <strong>{project}</strong>
    </p>
  );
}

export function ReplayNotes({ count, cost }: { count: number; cost: number }) {
  const { L, f, t } = useDash();
  return (
    <div className="hint breakdown-note">
      <p><strong>{t("recorded")}</strong> · {L.recordedVal(f.int(count), f.usd(cost))}</p>
      <p><strong>{t("estimate")}</strong> · {L.estNotes.join(". ")}.</p>
    </div>
  );
}
