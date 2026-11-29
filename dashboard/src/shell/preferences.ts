import type { Lang } from "../i18n.tsx";
import { providerOptions, type Model } from "../model.ts";

export const STYLES = ["classic", "console", "donut"] as const;
export type Style = (typeof STYLES)[number];
export type Theme = "light" | "dark";

// Preferences belong to this browser. Storage can be unavailable.
export const store = {
  get: (key: string) => { try { return localStorage.getItem(key); } catch { return null; } },
  set: (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* not remembered */ } },
};

export function readLanguage(): Lang {
  const saved = store.get("llmtop.lang");
  return saved === "en" || saved === "vi" ? saved : "en";
}

export function readTheme(): Theme {
  const saved = store.get("llmtop.theme");
  return saved === "dark" || saved === "light" ? saved
    : matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function readStyle(value: string | null): Style {
  return value === "classic" || value === "donut" ? value : "console";
}

export function readHiddenProviders(value: string | null): string[] {
  try {
    const names: unknown = JSON.parse(value ?? "[]");
    return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];
  } catch {
    return [];
  }
}

export function visibleModel(M: Model, hidden: readonly string[]): Model {
  const providers = M.providers.filter((name) => !hidden.includes(name));
  if (providers.length === M.providers.length) return M;

  const indexes = M.providers.map((name) => providers.indexOf(name));
  const visible = (s: number) => {
    const index = M.sessions[s].pr;
    return index === undefined || indexes[index] !== -1;
  };
  // Keep session, project, model and effort indexes stable. Only the provider list is compacted.
  const sessions = M.sessions.map((session) => session.pr === undefined ? session :
    { ...session, pr: indexes[session.pr] ?? session.pr });
  const facts = M.facts.filter(({ s }) => visible(s));
  const used = new Set(facts.map(({ s }) => sessions[s].p));
  const levels = new Set(facts.map(({ e }) => e));
  return {
    ...M, providers, sessions, facts,
    first: facts.reduce((first, fact) => fact.d < first ? fact.d : first, M.today),
    projectRank: M.projectRank.filter((project) => used.has(project)),
    levels: M.levels.filter((level) => levels.has(level)),
    compactions: M.compactions.filter(({ s }) => visible(s)),
    context: M.context.filter(({ s }) => visible(s)),
    subagents: M.subagents.filter(({ s }) => visible(s)),
    prColor: (provider) => M.prColor(M.providers.indexOf(providers[provider])),
  };
}

export function visibleOptions(M: Model, provider: number, restricted: boolean) {
  const options = providerOptions(M, provider);
  if (!restricted || provider >= 0) return options;

  const used = new Set(M.facts.map(({ m }) => m));
  return { ...options, models: options.models.filter((model) => used.has(model)) };
}
