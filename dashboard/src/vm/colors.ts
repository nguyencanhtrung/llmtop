import type { Model } from "../model.ts";

type ProviderFamily = "claude" | "codex" | "antigravity" | "4" | "5" | "unknown";
type ProjectSlot = 1 | 2 | 3 | 4 | 5 | 6 | "other";
type ProviderToken = `--prov-${ProviderFamily}`;
type ModelToken = ProviderToken | `--model-${Exclude<ProviderFamily, "unknown">}-${number}`;

function providerFamily(name: string, index: number): ProviderFamily {
  const key = name.toLowerCase();
  if (key === "agy" || key === "antigravity") return "antigravity";
  if (key === "claude" || key === "codex") return key;
  if (!key || key === "unknown") return "unknown";
  if (index === 3) return "4";
  if (index === 4) return "5";
  return "unknown";
}

// Rank from all facts so a date range or filter cannot change a model's family or shade.
export function buildColorVM(M: Model) {
  const families = M.providers.map(providerFamily);
  const output = M.models.map(() => new Map<number, number>());
  for (const fact of M.facts) {
    const provider = M.sessions[fact.s].pr ?? 0;
    const byProvider = output[fact.m];
    byProvider.set(provider, (byProvider.get(provider) ?? 0) + fact.o);
  }

  const modelProviders = output.map((byProvider) => {
    const ranked = [...byProvider].sort(([a, x], [b, y]) => y - x || a - b);
    return ranked[0]?.[0] ?? -1;
  });
  const models: ModelToken[] = M.models.map(() => "--prov-unknown");
  for (const [provider, family] of families.entries()) {
    if (family === "unknown") continue;
    const ranked = M.models.map((_, i) => i)
      .filter((i) => modelProviders[i] === provider && M.models[i] !== "unknown")
      .sort((a, b) => output[b].get(provider)! - output[a].get(provider)!);
    const shades = family === "4" || family === "5" ? 3 : 5;
    ranked.slice(0, shades).forEach((model, rank) => {
      models[model] = `--model-${family}-${rank + 1}`;
    });
  }
  const projectSlots = M.projects.map((): ProjectSlot => "other");
  const slots = [1, 2, 3, 4, 5, 6] as const;
  M.projectRank.slice(0, slots.length).forEach((project, i) => { projectSlots[project] = slots[i]; });
  return {
    providers: families.map((family): ProviderToken => `--prov-${family}`),
    modelProviders,
    models,
    projects: projectSlots.map((slot): `--proj-${ProjectSlot}` => `--proj-${slot}`),
    projectInk: projectSlots.map((slot): `--proj-ink-${ProjectSlot}` => `--proj-ink-${slot}`),
  };
}

export function effortColor(effort: number) {
  return effort >= 0 && effort < 5 ? `--effort-${effort + 1}` : "--req-weak";
}
