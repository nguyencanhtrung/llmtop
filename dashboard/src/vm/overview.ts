import { byDay, byDayKinds, dayAdd, group, mainLevel, sessionRows, slice, slotsOf, totals, type Fact, type Filter, type Model } from "../model.ts";
import type { UrlState } from "../state.ts";

const tokenVolume = ({ i, cr, cw, o }: Pick<Fact, "i" | "cr" | "cw" | "o">) => i + cr + cw + o;

export function buildOverviewVM(M: Model, F: Fact[], list: string[], filter: Filter, S: Pick<UrlState, "metric" | "split">, shown = M.projectRank.slice(0, 5)) {
  const { metric } = S;
  const now = totals(M, F), len = list.length, pf = dayAdd(filter.from, -len);
  const prev = pf >= M.first ? totals(M, slice(M, filter, pf, dayAdd(filter.from, -1))) : null;
  // What the cache saved follows how much work was done, so its line shows the share of cost spent reading the context instead.
  const reread = (x: ReturnType<typeof totals>) => x.k[0] / (x.c || 1);
  const daily = (pick: (x: Fact[]) => number) => list.map((d) => pick(F.filter((x) => x.d === d)));
  // The chart splits by model, project (the five largest and the rest) or effort level, and cost also by what it paid for;
  // web search and the part that cannot be split show only when present. Sessions count once, under their main model
  // and main level, so the stack adds up to the sessions.
  const split = (S.split === "kind" && metric !== "cost") || (S.split === "provider" && M.providers.length <= 1) ? "model" : S.split;
  const slots = slotsOf(list), hourly = slots !== list, sess = metric === "sess";
  const kindRows = split === "kind" ? byDayKinds(F, slots) : [];
  const keep = [0, 1, 2, 3, 4].filter((j) => j < 3 || kindRows.some((r) => r[j]));
  const lv = M.levels.filter((e) => F.some((x) => x.e === e));
  const by = {
    model: { groups: M.models.map((_, i) => i), key: (x: Fact) => (sess && M.sessions[x.s].parent >= 0 ? M.sessions[x.s].parent : x.m) },
    provider: { groups: M.providers.map((_, i) => i), key: (x: Fact) => M.sessions[x.s].pr ?? 0 },
    project: { groups: [...shown, -1], key: (x: Fact) => { const k = shown.indexOf(M.sessions[x.s].p); return k < 0 ? shown.length : k; } },
    effort: { groups: lv, key: (x: Fact) => { const r = M.sessions[x.s].runs; return lv.indexOf(sess && r.length ? mainLevel(r) : x.e); } },
  };
  const groups = split === "kind" ? keep : by[split].groups;
  const rows = split === "kind" ? kindRows.map((r) => keep.map((j) => r[j])) : byDay(F, slots, by[split].key, groups, metric);
  const sums = groups.map((_, k) => rows.reduce((n, r) => n + r[k], 0));
  const rowTotals = rows.map((row) => row.reduce((sum, value) => sum + value, 0));
  const peak = Math.max(0, ...rowTotals);
  const average = rowTotals.reduce((sum, value) => sum + value, 0) / (rowTotals.length || 1);
  const activeCols = groups.flatMap((_, k) => sums[k] > 0 ? [k] : []);
  const gp = group(F, (x) => M.sessions[x.s].p, metric);
  const projects = [...gp].map(([p, v]) => ({ p, v })).sort((a, b) => b.v - a.v).slice(0, 6);
  const top = sessionRows(M, F).sort((a, b) => (metric === "cost" ? b.c - a.c : b.o - a.o)).slice(0, 6);
  const series = {
    out: daily((x) => x.reduce((n, y) => n + y.o, 0)),
    cost: daily((x) => x.reduce((n, y) => n + y.c, 0)),
    sessions: daily((x) => new Set(x.map((y) => y.s)).size),
    hit: daily((x) => totals(M, x).hit),
    saved: daily((x) => x.reduce((n, y) => n + y.sv, 0)),
    speed: daily((x) => totals(M, x).tps ?? 0),
  };
  return { now, prev, totalTokens: tokenVolume(now), rereadNow: reread(now), rereadPrev: prev ? reread(prev) || undefined : undefined, series, slots, hourly, split, groupIds: groups, rows, sums, rowTotals, peak, average, activeCols, projects, top };
}

export type OverviewVM = ReturnType<typeof buildOverviewVM>;
