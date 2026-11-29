import type { Fact, Model } from "../model.ts";

export function providerBreakdown(M: Model, F: Fact[]) {
  const providers = M.providers.map((name, index) => ({
    name, index, output: 0, sessions: new Set<number>(), models: new Map<number, number>(),
  }));
  let total = 0;
  for (const fact of F) {
    const provider = providers[M.sessions[fact.s].pr ?? 0];
    if (!provider) continue;
    provider.output += fact.o;
    provider.sessions.add(fact.s);
    provider.models.set(fact.m, (provider.models.get(fact.m) ?? 0) + fact.o);
    total += fact.o;
  }
  return { total, providers: providers.filter((provider) => provider.sessions.size).map((provider) => ({
    ...provider, models: [...provider.models].sort((a, b) => b[1] - a[1]), sessions: provider.sessions.size,
  })) };
}
