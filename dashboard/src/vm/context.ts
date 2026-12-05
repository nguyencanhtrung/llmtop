import { dayAdd, keep, slice, type Compaction, type Ctx, type Fact, type Filter, type Model } from "../model.ts";

const median = (xs: (number | null)[]) => {
  const v = xs.filter((x): x is number => x !== null).sort((a, b) => a - b), m = v.length >> 1;
  return v.length ? (v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2) : null;
};
export const TAIL = 15; // requests after a session's last compaction under which it ended soon after
const LONG = 4; // compactions that make a session long
const NEAR = 0.03; // a point this close to where compaction fires now gives way to it
const PARTS = 4;
export const round5 = (v: number) => Math.round(v / 5000) * 5000; // a firing point as read: measured points scatter by a few thousand tokens
const compacting = (C: Compaction[]) => C.reduce((n, x) => n + (x.sum ?? 0) + x.rb, 0);
const reading = (F: Fact[]) => F.reduce((n, x) => n + (x.k?.[0] ?? 0), 0);
const costOf = (F: Fact[]) => F.reduce((n, x) => n + x.c, 0);

export type ReplayScope = "all" | "long";

export function buildContextVM(M: Model, F: Fact[], list: string[], filter: Filter, scope: ReplayScope) {
  const C = M.compactions.filter(keep(M, filter)), X = M.context.filter(keep(M, filter));
  const pf = dayAdd(filter.from, -list.length), pt = dayAdd(filter.from, -1), prev = pf >= M.first;
  const PC = prev ? M.compactions.filter(keep(M, filter, pf, pt)) : null, PF = prev ? slice(M, filter, pf, pt) : null;
  const total = costOf(F);
  const daily = <T extends { d: string }>(rows: T[], v: (x: T) => number) => list.map((d) => rows.reduce((n, x) => n + (x.d === d ? v(x) : 0), 0));
  const current = { count: C.length, compacting: compacting(C), reading: reading(F) };
  const prior = { count: PC?.length, compacting: PC ? compacting(PC) : undefined, reading: PF ? reading(PF) : undefined };
  const series = { count: daily(C, () => 1), compacting: daily(C, (x) => (x.sum ?? 0) + x.rb), reading: daily(F, (x) => x.k?.[0] ?? 0) };
  return { total, current, prior, series, compactions: buildCompactions(C), reading: buildReading(M, F, X), replay: buildReplay(M, C, X, scope) };
}

function buildCompactions(C: Compaction[]) {
  const main = C.filter((x) => !x.sub), auto = C.filter((x) => x.auto === 1);
  const parts = [auto.filter((x) => !x.sub).length, main.filter((x) => x.auto === 0).length, C.length - main.length];
  const measured = median(auto.filter((x) => !x.sub).map((x) => x.pre)) ?? median(auto.map((x) => x.pre)), fire = measured && round5(measured), kept = median(main.map((x) => x.kept));
  const paired = C.filter((x) => x.beforeRequest !== null && x.kept !== null);
  const before = median(paired.map((x) => x.beforeRequest)), after = median(paired.map((x) => x.kept));
  const adjacent = before === null || after === null ? null : { before, after, count: paired.length };
  const waits = C.map((x) => x.wait).filter((x): x is number => x !== null);
  const priced = C.filter((x) => x.sum !== null), sum = priced.reduce((n, x) => n + x.sum!, 0) / (priced.length || 1), rb = C.reduce((n, x) => n + x.rb, 0) / C.length;
  const soon = new Set(main.filter((x) => x.tail !== null && x.tail < TAIL).map((x) => x.s)).size;
  const groups = [1, 2, 3, 4].map((k) => main.filter((x) => (k < 4 ? x.nth === k : x.nth >= 4)));
  const intervals = groups.map((g) => ({ count: g.length, kept: median(g.map((x) => x.kept)), next: median(g.map((x) => x.next)), turns: median(g.map((x) => x.turns)) }));
  return { count: C.length, mainCount: main.length, parts, fire, kept, adjacent, wait: median(waits), timedCount: waits.length, totalWait: waits.reduce((a, b) => a + b, 0), sum, rb, soon, intervals };
}

function buildReading(M: Model, F: Fact[], X: Ctx[]) {
  const E = M.edges, n = E.length + 1;
  const b = new Array<number>(n + 1).fill(0), q = new Array<number>(n).fill(0);
  for (const x of X) { x.b.forEach((v, j) => { b[j] += v; }); x.n.forEach((v, j) => { q[j] += v; }); }
  const cost = b.reduce((a, v) => a + v, 0), reqs = q.reduce((a, v) => a + v, 0);
  const at300 = E.indexOf(300e3) + 1, above = b.slice(at300, n).reduce((a, v) => a + v, 0), aboveQ = q.slice(at300).reduce((a, v) => a + v, 0);
  const per = (j: number) => (q[j] ? b[j] / q[j] : 0), seen = q.map((v, j) => (v >= reqs * 0.01 ? j : -1)).filter((j) => j >= 0);
  const top = seen.at(-1) ?? -1, base = seen.includes(2) ? 2 : seen[0] ?? -1;
  const ctx = F.reduce((a, x) => a + x.i + x.cr + x.cw, 0) / (F.reduce((a, x) => a + x.q, 0) || 1);
  const max = Math.max(...b.slice(0, n));
  return { E, n, b, q, cost, reqs, above, aboveQ, per: q.map((_, j) => per(j)), top, base, ctx, max };
}

function buildReplay(M: Model, C: Compaction[], X: Ctx[], scope: ReplayScope) {
  const counts = new Map<number, number>();
  for (const x of M.compactions) if (!x.sub) counts.set(x.s, (counts.get(x.s) ?? 0) + 1);
  const long = (s: number) => (counts.get(s) ?? 0) >= LONG;
  const rows = X.filter((x) => x.r && (scope === "all" || long(x.s))), real = C.filter((x) => !x.sub && (scope === "all" || long(x.s)));
  const P = M.points, NOW = P.length;
  // Models whose points sit within NEAR of each other fire at one point: the point of the model with the most requests.
  const reqs = new Map<number, number>();
  for (const x of rows) if (M.fires[x.m]) reqs.set(M.fires[x.m]!, (reqs.get(M.fires[x.m]!) ?? 0) + x.n.reduce((a, v) => a + v, 0));
  const levels = [...reqs.keys()].sort((a, b) => a - b);
  const one = levels.length && levels.at(-1)! <= levels[0] * (1 + NEAR) ? [...reqs].sort((a, b) => b[1] - a[1])[0][0] : null;
  const point = (j: number) => {
    const v = [0, 0, 0, 0], sess = new Set<number>();
    for (const x of rows) { for (let k = 0; k < PARTS; k++) v[k] += x.r![j * PARTS + k]; if (x.r![j * PARTS] > 0) sess.add(x.s); }
    return { n: v[0], sess: sess.size, parts: [v[1], v[2], v[3]], total: v[1] + v[2] + v[3] };
  };
  const shown = [
    ...P.map((p, j) => ({ j, at: p, now: false })).filter((x) => !(one && Math.abs(x.at - one) <= one * NEAR)),
    ...(levels.length ? [{ j: NOW, at: one ?? levels[0], now: true }] : []),
  ].sort((a, b) => a.at - b.at || Number(a.now) - Number(b.now)).map((x) => ({ ...x, ...point(x.j) }))
    // Past the first point at which nothing compacts, the rows repeat it, save the default.
    .filter((x, i, all) => x.now || x.j === NOW - 1 || x.n > 0 || !all.slice(0, i).some((y) => y.n === 0));
  const base = shown.find((x) => x.now) ?? null, max = Math.max(1, ...shown.map((x) => x.total));
  return { hasRows: rows.length > 0, recorded: real.length, recordedCost: compacting(real), P, shown, one, levels, base, max };
}

export type ContextVM = ReturnType<typeof buildContextVM>;
