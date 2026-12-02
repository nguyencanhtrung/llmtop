// What the address bar holds: the view as the path, the window, filters, chart metric, sort, search and opened session as the
// query. Filters are kept by name, so a link still means the same project after new data reorders the lists.
// Defaults are left out of the URL.

export const VIEWS = ["overview", "activity", "context", "models", "projects", "sessions", "subagents"] as const;
// A built-in view, or the id of one a host package adds.
export type View = string;
export const RANGES = ["1", "7", "14", "30", "all"] as const;
export const SORTS = ["start", "dur", "turns", "out", "cost", "ctx"] as const;
export type SortKey = (typeof SORTS)[number];
const SESSION_SCOPES = ["", "rebuild", "compaction", "subagent"] as const;
export type SessionScope = (typeof SESSION_SCOPES)[number];

export type UrlState = {
  view: View;
  range: string; // one of RANGES, or "" for the custom window from–to
  from: string; to: string;
  provider: string; project: string; model: string; effort: string; machine: string; // "" for all
  metric: "out" | "cost" | "sess";
  split: "model" | "provider" | "project" | "effort" | "kind"; // how the overview splits its chart; kind is for cost only
  heat: "req" | "out"; // what the hour heatmap counts
  chart: "bar" | "area" | "share"; // how per-day and per-hour charts draw their totals, or each slot as 100%
  sort: SortKey; dir: 1 | -1;
  q: string;
  session?: string; // stable key of the detail panel on the current view
  sessionsBy?: SessionScope;
};

export const DEFAULTS: UrlState = { view: "overview", range: "14", from: "", to: "", provider: "", project: "", model: "", effort: "", machine: "", metric: "out", split: "model", heat: "req", chart: "bar", sort: "start", dir: -1, q: "" };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const oneOf = <T extends string>(list: readonly T[], v: string | null, fallback: T): T => (list.includes(v as T) ? (v as T) : fallback);

export function parseUrl(pathname: string, search: string, extraViews: readonly string[] = []): UrlState {
  const p = new URLSearchParams(search);
  const from = p.get("from") ?? "", to = p.get("to") ?? "";
  const custom = DAY.test(from) && DAY.test(to) && from <= to;
  const session = p.get("session");
  const scope = oneOf(SESSION_SCOPES, p.get("sessionsBy"), "");
  return {
    view: oneOf([...VIEWS, ...extraViews], pathname.replace(/^\/+|\/+$/g, ""), DEFAULTS.view),
    range: custom ? "" : oneOf(RANGES, p.get("range"), DEFAULTS.range as (typeof RANGES)[number]),
    from: custom ? from : "", to: custom ? to : "",
    provider: p.get("provider") ?? "", project: p.get("project") ?? "", model: p.get("model") ?? "", effort: p.get("effort") ?? "", machine: p.get("machine") ?? "",
    metric: oneOf(["out", "cost", "sess"] as const, p.get("metric"), "out"),
    split: oneOf(["model", "provider", "project", "effort", "kind"] as const, p.get("split"), "model"),
    heat: oneOf(["req", "out"] as const, p.get("heat"), "req"),
    chart: oneOf(["bar", "area", "share"] as const, p.get("chart"), "bar"),
    sort: oneOf(SORTS, p.get("sort"), DEFAULTS.sort),
    dir: p.get("dir") === "asc" ? 1 : -1,
    q: p.get("q") ?? "",
    ...(session ? { session } : {}),
    ...(scope ? { sessionsBy: scope } : {}),
  };
}

export function toUrl(s: UrlState): string {
  const p = new URLSearchParams();
  if (s.range) { if (s.range !== DEFAULTS.range) p.set("range", s.range); } else { p.set("from", s.from); p.set("to", s.to); }
  for (const k of ["provider", "project", "model", "effort", "machine", "q", "session", "sessionsBy"] as const) {
    const value = s[k];
    if (value) p.set(k, value);
  }
  if (s.metric !== DEFAULTS.metric) p.set("metric", s.metric);
  if (s.split !== DEFAULTS.split) p.set("split", s.split);
  if (s.heat !== DEFAULTS.heat) p.set("heat", s.heat);
  if (s.chart !== DEFAULTS.chart) p.set("chart", s.chart);
  if (s.sort !== DEFAULTS.sort) p.set("sort", s.sort);
  if (s.dir === 1) p.set("dir", "asc");
  const query = p.toString();
  return `/${s.view === DEFAULTS.view ? "" : s.view}${query ? `?${query}` : ""}`;
}
