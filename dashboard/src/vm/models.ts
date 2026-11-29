import { behavior, costParts, mainLevel, totals, vsHigh, type Fact, type Model } from "../model.ts";

export function buildModelsVM(M: Model, F: Fact[]) {
  const all = totals(M, F);
  const per = M.models.map((n, m) => ({ n, m, tt: totals(M, F.filter((y) => y.m === m)) })).filter((r) => r.tt.q);
  const rows = per.map((r) => ({ ...r, parts: costParts(r.tt.c, r.tt.k) }));
  return { all, providerCosts: modelCostsByProvider(M, F), per: rows, behaviors: behavior(M, F), efforts: buildEfforts(M, F) };
}

// A model can run on several providers. Keep each fact's cost with its actual provider.
function modelCostsByProvider(M: Model, F: Fact[]) {
  const byProvider = new Map<number, Map<number, number>>();
  for (const fact of F) {
    const provider = M.sessions[fact.s].pr ?? 0;
    let costs = byProvider.get(provider);
    if (!costs) {
      costs = new Map();
      byProvider.set(provider, costs);
    }
    costs.set(fact.m, (costs.get(fact.m) ?? 0) + fact.c);
  }
  return [...byProvider].sort(([a], [b]) => a - b).map(([provider, costs]) => {
    const models = Array.from(costs, ([model, cost]) => ({ model, cost })).sort((a, b) => b.cost - a.cost);
    return { provider, models, cost: models.reduce((sum, row) => sum + row.cost, 0) };
  });
}

function buildEfforts(M: Model, F: Fact[]) {
  const lv = M.levels.filter((e) => F.some((x) => x.e === e));
  const total = (pick: (x: Fact) => number) => lv.map((e) => F.reduce((n, x) => n + (x.e === e ? pick(x) : 0), 0));
  const share = (arr: number[]) => { const sum = arr.reduce((a, b) => a + b, 0) || 1; return arr.map((v) => v / sum); };
  const q = total((x) => x.q), o = total((x) => x.o), th = total((x) => x.th), c = total((x) => x.c), sq = share(q), so = share(o), sth = share(th), sc = share(c);
  let k = 0;
  lv.forEach((_, i) => { if (Math.abs(sc[i] - sq[i]) > Math.abs(sc[k] - sq[k])) k = i; });
  // Sessions whose main thread changed level; the Sessions table draws their levels.
  const ss = [...new Set(F.filter((x) => !x.sub).map((x) => x.s))].map((s) => M.sessions[s]), sw = ss.filter((x) => x.runs.length > 1);
  // Each session once, under the level its main thread ran most.
  const n = lv.map((e) => ss.filter((x) => x.runs.length && mainLevel(x.runs) === e).length), sn = share(n);
  // What effort controls: how much a request writes (thinking included) at each level, model by model, and against
  // the same model's high within the sessions that ran both, since most sessions keep one level and the levels would
  // otherwise compare different work. Cost per request follows the context more than the effort, so it stays in the tooltip.
  const price = M.models.map((n, m) => {
    const cells = lv.map((e) => { const x = F.filter((y) => y.m === m && y.e === e); return { e, q: x.reduce((a, y) => a + y.q, 0), o: x.reduce((a, y) => a + y.o, 0), th: x.reduce((a, y) => a + y.th, 0), c: x.reduce((a, y) => a + y.c, 0) }; });
    return { n, m, cells: cells.map((r) => ({ ...r, vs: r.e !== 2 && r.q ? vsHigh(F, m, r.e, 2) : null })) };
  }).filter((r) => r.cells.some((x) => x.q));
  const allC = c.reduce((a, b) => a + b, 0) || 1;
  return { lv, q, o, th, c, sq, so, sth, sc, k, ss, sw, n, sn, price, allC };
}

export type ModelsVM = ReturnType<typeof buildModelsVM>;
