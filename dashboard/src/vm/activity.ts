import { dayAdd, rebuilds, skillUses, slice, slotsOf, toolCalls, type Fact, type Filter, type Model, type Session } from "../model.ts";
import type { UrlState } from "../state.ts";

const work = (M: Model, F: Fact[]) => {
  const ids = [...new Set(F.map((x) => x.s))], ss = ids.map((s) => M.sessions[s]), add = (k: (s: Session) => number) => ss.reduce((n, s) => n + k(s), 0);
  return { ids, ss, api: add((s) => s.api), tool: add((s) => s.tool), idle: add((s) => Math.max(0, s.dur * 60 - s.api - s.tool)), owner: add((s) => s.owner), compact: add((s) => s.compact), la: add((s) => s.la), lr: add((s) => s.lr) };
};

// How long the agent worked, waiting for the model or running tools, for each owner turn.
const perTurn = (w: { api: number; tool: number; owner: number }) => (w.owner ? (w.api + w.tool) / w.owner : 0);

export const ACTIVITY_PREVIEW_SIZE = 12;

export function buildActivityVM(M: Model, F: Fact[], list: string[], filter: Filter, by: UrlState["heat"]) {
  const w = work(M, F), pf = dayAdd(filter.from, -list.length);
  const p = pf >= M.first ? work(M, slice(M, filter, pf, dayAdd(filter.from, -1))) : null;

  // Per day by session start, or per hour in a one-day window.
  const slots = slotsOf(list), hourly = slots !== list;
  const at = (s: Session) => slots.indexOf(hourly ? s.hour : s.day);
  const per = (k: (s: Session) => number) => { const out = slots.map(() => 0); w.ss.forEach((s) => { const i = at(s); if (i >= 0) out[i] += k(s); }); return out; };
  const api = per((s) => s.api / 3600), tool = per((s) => s.tool / 3600), idle = per((s) => Math.max(0, s.dur * 60 - s.api - s.tool) / 3600);
  const la = per((s) => s.la), lr = per((s) => s.lr);
  const daily = (k: (s: Session) => number) => list.map((d) => w.ss.reduce((n, s) => n + (s.day === d ? k(s) : 0), 0));
  const series = {
    api: daily((s) => s.api),
    tool: daily((s) => s.tool),
    owner: daily((s) => s.owner),
    lines: daily((s) => s.la + s.lr),
    compact: daily((s) => s.compact),
    perTurn: list.map((d) => { const ss = w.ss.filter((s) => s.day === d), o = ss.reduce((n, s) => n + s.owner, 0); return o ? ss.reduce((n, s) => n + s.api + s.tool, 0) / o : 0; }),
  };
  const r = rebuilds(F);
  const count = r.start.n + r.compaction.n + r.idle.n + r.other.n;
  return { w, p, slots, timeRows: slots.map((_, i) => [api[i], tool[i]]), lineRows: slots.map((_, i) => [la[i], lr[i]]), idle, series, perTurnNow: perTurn(w), perTurnPrior: p ? perTurn(p) : undefined, heat: buildHeat(F, by), tools: buildTools(M, w.ids), skills: buildSkills(M, w.ids), rebuild: { r, count, gmax: Math.max(1, ...r.gaps) } };
}

function buildHeat(F: Fact[], by: UrlState["heat"]) {
  const g = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  let max = 0, peak = [0, 0];
  // Beside the grid: the weekend's and the night's share, and how many sessions had requests in the same hour.
  let all = 0, weekend = 0, night = 0;
  const slots = new Map<string, Set<number>>();
  for (const x of F) {
    const wd = (new Date(x.d + "T00:00:00Z").getUTCDay() + 6) % 7, v = by === "req" ? x.q : x.o;
    g[wd][x.h] += v; all += v;
    if (wd >= 5) weekend += v;
    if (x.h >= 22 || x.h < 6) night += v;
    if (g[wd][x.h] > max) { max = g[wd][x.h]; peak = [wd, x.h]; }
    const k = x.d + " " + x.h;
    if (!slots.has(k)) slots.set(k, new Set());
    slots.get(k)!.add(x.s);
  }
  const same = [...slots.values()].map((s) => s.size).sort((a, b) => a - b), mid = same[Math.floor(same.length / 2)], most = same[same.length - 1];
  return { g, max, peak, all, weekend, night, mid, most };
}

function buildTools(M: Model, ids: number[]) {
  const rows = toolCalls(M, ids);
  const calls = rows.reduce((n, [, [c]]) => n + c, 0), errs = rows.reduce((n, [, [, e]]) => n + e, 0), tmax = Math.max(1, ...rows.map(([, [c]]) => c));
  const worst = [...rows].sort((a, b) => b[1][1] - a[1][1])[0];
  return { rows, calls, errs, tmax, worst };
}

function buildSkills(M: Model, ids: number[]) {
  const rows = skillUses(M, ids), uses = rows.reduce((n, r) => n + r.command + r.agent, 0);
  const top = new Set([...rows].sort((a, b) => b.command + b.agent - (a.command + a.agent)).slice(0, ACTIVITY_PREVIEW_SIZE).map((r) => r.name));
  const max = Math.max(1, ...rows.map((r) => r.command + r.agent));
  return { rows, uses, preview: rows.filter((r) => top.has(r.name)), max };
}

export type ActivityVM = ReturnType<typeof buildActivityVM>;
