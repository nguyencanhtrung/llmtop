import { useDash } from "./dash.ts";
import type { Fact } from "./model.ts";
import { scopedSessionIds, type RelatedSessionScope } from "./vm/sessions.ts";

const LABELS = {
  rebuild: "sessionsWithRebuild",
  compaction: "sessionsWithCompaction",
  subagent: "sessionsWithSubagent",
} as const;

export function RelatedSessions({ F, scope }: { F: Fact[]; scope: RelatedSessionScope }) {
  const { M, filter, t, set } = useDash();
  if (!scopedSessionIds(M, F, scope, filter).size) return null;
  return <button type="button" className="link" onClick={() => set({
    view: "sessions", sessionsBy: scope, q: "", sort: "cost", dir: -1,
  })}>{t(LABELS[scope])} →</button>;
}

export function ActiveSessionScope() {
  const { S, t, set } = useDash();
  if (!S.sessionsBy) return null;
  return (
    <p className="session-scope">
      <strong>{t(LABELS[S.sessionsBy])}</strong>
      <button type="button" className="link" onClick={() => set({ sessionsBy: "" })}>{t("clearSessionScope")}</button>
    </p>
  );
}
