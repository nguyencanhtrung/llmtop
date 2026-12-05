import type { Model } from "../model.ts";
import { FILTER_KEYS, type FilterKey } from "./filterChoices.ts";

export type FilterSuggestion = { key: FilterKey; value: string }[];
type Candidate = FilterSuggestion[number] & { text: string };

export const searchable = (text: string) => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replaceAll("đ", "d");

export function paletteFilters(M: Model): Candidate[] {
  const used = {
    provider: new Set<number>(), project: new Set<number>(), model: new Set<number>(), effort: new Set<number>(), machine: new Set<number>(),
  };
  for (const row of M.facts) {
    const session = M.sessions[row.s];
    used.provider.add(session.pr ?? -1);
    used.project.add(session.p);
    used.model.add(row.m);
    used.effort.add(row.e);
    if (M.machines.length > 1) used.machine.add(session.mc ?? 0);
  }
  const names = { provider: M.providers, project: M.projects, model: M.models, effort: M.efforts, machine: M.machines };
  return FILTER_KEYS.flatMap((key) => [...used[key]].flatMap((index) => {
    const name = names[key][index];
    const value = key === "project" ? M.projectIds[index] : name;
    return name ? [{ key, value, text: searchable(name) }] : [];
  }));
}

export function suggestFilters(candidates: Candidate[], query: string): FilterSuggestion[] {
  const words = searchable(query).trim().match(/(?:[^\s"]|"[^"]*")+/g) ?? [];
  if (!words.length) return [];
  const search = (word: string) => {
    const prefix = word.split(":")[0] as FilterKey;
    const field = word.includes(":") && FILTER_KEYS.includes(prefix) ? prefix : undefined;
    const term = (field ? word.slice(field.length + 1) : word).replaceAll('"', "");
    return candidates.filter(({ key, text }) => (!field || key === field) && (term ? text.includes(term) : field !== undefined))
      .sort((a, b) => Number(b.text.startsWith(term)) - Number(a.text.startsWith(term)))
      .slice(0, 8);
  };
  const results: FilterSuggestion[] = [];
  const seen = new Set<string>();
  const add = (selection: Candidate[]) => {
    if (!selection.length || results.length >= 8) return;
    const id = JSON.stringify(FILTER_KEYS.map((key) => selection.find((item) => item.key === key)?.value));
    if (!seen.has(id)) {
      seen.add(id);
      results.push(selection.map(({ key, value }) => ({ key, value })));
    }
  };

  if (words.length > 1 && words.length <= FILTER_KEYS.length) {
    const matches = words.map(search);
    const combine = (selection: Candidate[], index: number) => {
      if (index === matches.length) return add(selection);
      for (const candidate of matches[index]) {
        if (results.length >= 5) break;
        if (!selection.some(({ key }) => key === candidate.key)) combine([...selection, candidate], index + 1);
      }
    };
    combine([], 0);
  }
  for (const candidate of search(words.join(" "))) add([candidate]);
  if (words.length > 1) for (const word of words) for (const candidate of search(word)) add([candidate]);
  return results;
}
