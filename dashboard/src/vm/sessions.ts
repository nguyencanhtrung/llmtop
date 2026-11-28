import { sessionRows, type Fact, type Model, type SessionRow } from "../model.ts";
import type { SortKey, UrlState } from "../state.ts";

const SORT: Record<SortKey, (r: SessionRow) => string | number> = {
    start: (r) => r.x.day + String(r.x.hour).padStart(2, "0") + String(r.x.min).padStart(2, "0"),
    dur: (r) => r.x.dur, turns: (r) => r.x.owner, out: (r) => r.o, cost: (r) => r.c, ctx: (r) => r.ctx,
};

export function buildSessionsVM(M: Model, F: Fact[], S: Pick<UrlState, "q" | "sort" | "dir">, limit: number) {
  const q = S.q.trim().toLowerCase();
  const rows = sessionRows(M, F).filter((r) => !q || (r.x.title + " " + M.projects[r.x.p] + " " + (M.providers[r.x.pr ?? 0] ?? "")).toLowerCase().includes(q));
  const key = SORT[S.sort];
  rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0) * S.dir);
  return { rows: rows.slice(0, limit), total: rows.length };
}

export type SessionsVM = ReturnType<typeof buildSessionsVM>;
