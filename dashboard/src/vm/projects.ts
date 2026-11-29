import { totals, type Fact, type Metric, type Model, type Session } from "../model.ts";

const at = (s: Session) => s.day + String(s.hour).padStart(2, "0") + String(s.min).padStart(2, "0");

// What a set of facts adds up to, per session where the figure is the session's (length, turns, compactions,
// lines): a session that crosses the window's edge counts whole.
function sum(M: Model, F: Fact[]) {
  const ss = [...new Set(F.map((x) => x.s))].map((s) => M.sessions[s]);
  const add = (k: (s: Session) => number) => ss.reduce((n, s) => n + k(s), 0);
  return { tt: totals(M, F), n: ss.length, dur: add((s) => s.dur), owner: add((s) => s.owner), compact: add((s) => s.compact), lines: add((s) => s.la + s.lr), last: ss.reduce<Session | null>((a, s) => (!a || at(s) > at(a) ? s : a), null) };
}
export type ProjectSum = ReturnType<typeof sum>;
const ratio = (a: number, b: number) => (b ? a / b : NaN);

export const projectValues = {
  last: (r: ProjectSum) => (r.last ? at(r.last) : ""),
  sess: (r: ProjectSum) => r.n,
  cost: (r: ProjectSum) => r.tt.c,
  cps: (r: ProjectSum) => ratio(r.tt.c, r.n),
  dur: (r: ProjectSum) => ratio(r.dur, r.n),
  turns: (r: ProjectSum) => ratio(r.owner, r.n),
  compact: (r: ProjectSum) => ratio(r.compact, r.n),
  hit: (r: ProjectSum) => r.tt.hit,
  kloc: (r: ProjectSum) => ratio(r.tt.c * 1000, r.lines),
};

export type ProjectColumn = keyof typeof projectValues;
export type ProjectOrder = { k: ProjectColumn | "project"; dir: 1 | -1 };

export function buildProjectsVM(M: Model, F: Fact[], metric: Metric, order: ProjectOrder, trendDays?: readonly string[]) {
  const by = new Map<number, Fact[]>();
  for (const x of F) {
    const p = M.sessions[x.s].p;
    const facts = by.get(p);
    if (facts) facts.push(x);
    else by.set(p, [x]);
  }
  const rows = [...by].map(([p, pf]) => ({ p, ...sum(M, pf) })), all = sum(M, F);

  const key = (r: (typeof rows)[number]) => order.k === "project" ? M.projects[r.p].toLowerCase() : projectValues[order.k](r);
  // Missing ratios sort last either way.
  rows.sort((a, b) => { const x = key(a), y = key(b); if (Number.isNaN(x)) return 1; if (Number.isNaN(y)) return -1; return (x < y ? -1 : x > y ? 1 : 0) * order.dir; });
  // Sessions and cost carry a bar against the largest project; the ratios do not, since they do not add up.
  const most = { sess: Math.max(0, ...rows.map((r) => r.n)), cost: Math.max(0, ...rows.map((r) => r.tt.c)) };
  const value = (r: ProjectSum) => (metric === "cost" ? r.tt.c : metric === "sess" ? r.n : r.tt.o);
  const items = rows.map((r) => ({ p: r.p, v: value(r) })).filter((x) => x.v > 0).sort((a, b) => b.v - a.v);
  const total = items.reduce((n, x) => n + x.v, 0);
  const trends = new Map<number, number[]>();
  if (trendDays) {
    const dayIndex = new Map(trendDays.map((day, index) => [day, index]));
    for (const [project, facts] of by) {
      const series = trendDays.map(() => 0);
      for (const fact of facts) {
        const index = dayIndex.get(fact.d);
        if (index !== undefined) series[index] += fact.o;
      }
      trends.set(project, series);
    }
  }
  return { rows, all, most, items, total, trends };
}

export type ProjectsVM = ReturnType<typeof buildProjectsVM>;
