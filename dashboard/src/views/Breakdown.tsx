import type { ReactNode } from "react";
import { useDash } from "../dash.ts";
import { toUrl, type UrlState } from "../state.ts";
import "./breakdown.css";

type Breakdown = { project: string; count: string } | { model: string; provider?: string };

export function BreakdownSessions({ children, detail, ...breakdown }: Breakdown & { children: ReactNode; detail?: string }) {
  const { S, t, set } = useDash();
  const isProject = "project" in breakdown;
  const name = isProject ? breakdown.project : breakdown.model;
  const scope = isProject ? { project: name } : breakdown;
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
