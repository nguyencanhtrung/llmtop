import { CAUSES, keep, sessionRows, type Fact, type Filter, type Model, type SessionRow } from "../model.ts";
import type { SessionScope, SortKey, UrlState } from "../state.ts";

const SORT: Record<SortKey, (r: SessionRow) => string | number> = {
    start: (r) => r.x.day + String(r.x.hour).padStart(2, "0") + String(r.x.min).padStart(2, "0"),
    dur: (r) => r.x.dur, turns: (r) => r.x.owner, out: (r) => r.o, cost: (r) => r.c, ctx: (r) => r.ctx,
};

export type RelatedSessionScope = Exclude<SessionScope, "">;

export function scopedSessionIds(M: Model, F: Fact[], scope: RelatedSessionScope, filter?: Filter): Set<number> {
  switch (scope) {
    case "compaction": {
      const available = new Set(F.map(({ s }) => s));
      const matches = filter ? keep(M, filter) : () => true;
      return new Set(M.compactions.filter((event) => available.has(event.s) && matches(event)).map(({ s }) => s));
    }
    case "rebuild":
      return new Set(F.filter(({ rb }) => rb && CAUSES.some((_, i) => rb[i * 3] > 0)).map(({ s }) => s));
    case "subagent":
      return new Set(F.filter(({ sub }) => sub > 0).map(({ s }) => s));
  }
}

export function buildSessionsVM(M: Model, F: Fact[], S: Pick<UrlState, "q" | "sort" | "dir" | "sessionsBy">, limit: number, filter?: Filter) {
  const q = S.q.trim().toLowerCase();
  const ids = S.sessionsBy ? scopedSessionIds(M, F, S.sessionsBy, filter) : null;
  const rows = sessionRows(M, ids ? F.filter(({ s }) => ids.has(s)) : F).filter(
    (r) => !q || (r.x.title + " " + M.projects[r.x.p] + " " + (M.providers[r.x.pr ?? 0] ?? "")).toLowerCase().includes(q),
  );
  const key = SORT[S.sort];
  rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0) * S.dir);
  return { rows: rows.slice(0, limit), total: rows.length };
}

export type SessionsVM = ReturnType<typeof buildSessionsVM>;
