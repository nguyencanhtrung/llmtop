import { dayAdd, slice, type Filter, type Model } from "../model.ts";
import type { UrlState } from "../state.ts";

// machine is a filter only when a machine is registered or holds data: M.machines then lists more than "local".
export const FILTER_KEYS = ["provider", "project", "model", "effort", "machine"] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];

export function choices(M: Model, filter: Filter, key: FilterKey) {
  const output = new Map<number, number>();
  const facts = slice(M, { ...filter, [key]: -1 });
  for (const fact of facts) {
    const session = M.sessions[fact.s];
    const id = key === "provider" ? session.pr ?? -1 : key === "project" ? session.p : key === "model" ? fact.m : key === "effort" ? fact.e : session.mc ?? 0;
    if (id >= 0) output.set(id, (output.get(id) ?? 0) + fact.o);
  }
  return output;
}

export function providerForModel(M: Model, model: number): string | undefined {
  const providers = new Set(M.facts.filter(({ m }) => m === model).map(({ s }) => M.sessions[s].pr));
  return providers.size === 1 ? M.providers[[...providers][0] ?? -1] : undefined;
}

export function windowFor(M: Model, state: Pick<UrlState, "from" | "to" | "range">) {
  return !state.range ? { from: state.from, to: state.to } : {
    from: state.range === "all" ? M.first : dayAdd(M.today, 1 - Number(state.range)), to: M.today,
  };
}
