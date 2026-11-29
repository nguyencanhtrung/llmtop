import { mainLevel, totals, type Fact, type Model } from "../model.ts";

export function buildSubagentsVM(M: Model, F: Fact[], model: number) {
  const all = totals(M, F);
  const per = M.models.map((n, m) => {
    const x = F.filter((y) => y.m === m), sub = x.reduce((a, y) => a + (y.sub ? y.o : 0), 0);
    return { n, m, tt: totals(M, x), sub };
  }).filter((r) => r.tt.q);
  const sess = new Set(F.map((x) => x.s)), subs = M.subagents.filter((a) => sess.has(a.s) && (model < 0 || a.m === model));
  const routes = M.models.map((n, p) => ({ n, p, row: M.models.map((_, m) => subs.filter((a) => a.parent === p && a.m === m).length) })).filter((r) => r.row.some(Boolean));
  const types = M.types.map((n, k) => {
    const list = subs.filter((a) => a.type === k), mix = M.models.map(() => 0);
    list.forEach((a) => mix[a.m]++);
    return { n, count: list.length, mix, o: list.reduce((x, a) => x + a.o, 0) };
  }).filter((r) => r.count).sort((a, b) => b.count - a.count);
  const subOut = per.reduce((n, r) => n + r.sub, 0);
  const subModelIdx = new Set(subs.flatMap((a) => [a.m, a.parent]).filter((m) => m >= 0));
  const models = [...subModelIdx].sort((a, b) => a - b);
  // Requests by effort level, per model the subagents ran on.
  const SF = F.filter((x) => x.sub), subLv = M.levels.filter((e) => SF.some((x) => x.e === e));
  // How often a subagent ran on another model than the one that spawned it, and what subagents cost.
  const moved = subs.filter((a) => a.m !== a.parent).length, subCost = SF.reduce((n, x) => n + x.c, 0);
  // Subagent requests against the level the session's main thread ran most; levels past max have no order.
  let lo = 0, hi = 0, same = 0;
  for (const x of SF) {
    const r = M.sessions[x.s].runs, p = r.length ? mainLevel(r) : -1;
    if (p < 0 || p > 4 || x.e > 4) continue;
    if (x.e < p) lo += x.q; else if (x.e > p) hi += x.q; else same += x.q;
  }
  const ranked = lo + hi + same;
  const subRequests = SF.reduce((n, x) => n + x.q, 0);
  const subEff = M.models.map((n, m) => ({ n, m, c: subLv.map((e) => SF.reduce((a, x) => a + (x.m === m && x.e === e ? x.q : 0), 0)) })).filter((r) => r.c.some(Boolean));
  return { all, per, subs, routes, types, subOut, models, subLv, moved, subCost, subRequests, lo, hi, same, ranked, subEff };
}

export type SubagentsVM = ReturnType<typeof buildSubagentsVM>;
