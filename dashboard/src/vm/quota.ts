// The Quota view's rows: what each provider reports about its plan limits, ready to draw. Pure; the clock is a parameter.

export type QuotaWindow = { windowMinutes: number | null; usedPercent: number; resetsAt: number | null };
export type QuotaGroup = { name: string | null; windows: QuotaWindow[] };
export type QuotaProvider = {
  id: "claude" | "codex" | "agy" | (string & {});
  account?: string;
  label?: string;
  plan: string | null;
  updatedAt: number | null; // epoch seconds
  status: "ok" | "empty" | "unsupported";
  hint?: string; // a code: "claude-statusline" | "codex-none" | "agy-refresh"; unknown codes are shown raw
  groups: QuotaGroup[];
  extras?: { credits?: string; costUsd?: number }; // credits: "none" | "unlimited" | a balance
};
export type QuotaPayload = { providers: QuotaProvider[] };

export const providerKey = (p: Pick<QuotaProvider, "id" | "account">): string =>
  p.account ? `${p.id}:${p.account}` : p.id;

export const replaceProvider = (list: QuotaProvider[], next: QuotaProvider): QuotaProvider[] => {
  const key = providerKey(next);
  return list.map((p) => (providerKey(p) === key ? next : p));
};

export const agyRefreshUrl = (p: Pick<QuotaProvider, "account">): string =>
  p.account ? `/api/quota/agy?account=${encodeURIComponent(p.account)}` : "/api/quota/agy";

export type RefreshCallbacks = {
  onStart: (key: string) => void;
  onSuccess: (key: string, next: QuotaProvider) => void;
  onError: (key: string, code: string, raw: string) => void;
  onDone: (key: string) => void;
};

export type RefreshFetcher = (url: string, init: { method: "POST" }) => Promise<QuotaProvider | { error: string; code?: string }>;

export async function refreshAgyAccounts(
  providers: QuotaProvider[],
  fetcher: RefreshFetcher,
  cb: RefreshCallbacks,
): Promise<void> {
  const targets = providers.filter((p) => p.id === "agy" && p.status !== "unsupported");
  await Promise.all(targets.map(async (p) => {
    const key = providerKey(p);
    cb.onStart(key);
    try {
      const r = await fetcher(agyRefreshUrl(p), { method: "POST" });
      if ("error" in r) cb.onError(key, r.code ?? "", r.error);
      else cb.onSuccess(key, r);
    } catch (e) {
      const err = e as { code?: string; message?: string };
      cb.onError(key, err?.code ?? "", err?.message ?? "");
    } finally {
      cb.onDone(key);
    }
  }));
}

export type Tone = "ok" | "warn" | "danger";
export type Units = { d: string; h: string; m: string; s: string };
export type WindowUnits = { d: string; h: string; min: string; limit: string }; // suffixes, spaces included
export const EN_WINDOW_UNITS: WindowUnits = { d: "d", h: "h", min: " min", limit: "limit" };

export const STALE_SECONDS = 10 * 60;

// 300 -> 5h, 10080 -> 7d, whole days -> Nd, whole hours -> Nh, else N min (unit words from u). No length known: u.limit.
export function windowLabel(minutes: number | null, u: WindowUnits = EN_WINDOW_UNITS): string {
  if (minutes == null || !(minutes > 0)) return u.limit;
  if (minutes % 1440 === 0) return `${minutes / 1440}${u.d}`;
  if (minutes % 60 === 0) return `${minutes / 60}${u.h}`;
  return `${Number.isInteger(minutes) ? minutes : Math.round(minutes * 10) / 10}${u.min}`;
}

// Under 60 is fine, 60 to 85 is a warning, above 85 is danger.
export const toneOf = (percent: number): Tone => (percent > 85 ? "danger" : percent >= 60 ? "warn" : "ok");

export const clampPercent = (p: number) => (Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : 0);

// Share of the window still available, whole percent 0..100, the complement of the rounded used figure so the two always add up to 100; an expired window has nothing to report.
export const leftPercent = (used: number, expired = false): number | null => (expired ? null : 100 - Math.round(clampPercent(used)));

// How far through its window the clock is, 0 to 1; null unless both the reset and the length are known.
export function elapsedFraction(w: QuotaWindow, now: number): number | null {
  if (w.resetsAt == null || !(w.windowMinutes! > 0)) return null;
  const length = w.windowMinutes! * 60;
  return Math.min(1, Math.max(0, (now - (w.resetsAt - length)) / length));
}

export const hasReset = (w: QuotaWindow, now: number) => w.resetsAt != null && w.resetsAt <= now;

// "3d 6h", "2h 14m", "5m"; under a minute "<1m".
export function formatDuration(seconds: number, u: Units = { d: "d", h: "h", m: "m", s: "s" }): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}${u.d} ${h}${u.h}`;
  if (h) return `${h}${u.h} ${m}${u.m}`;
  return m ? `${m}${u.m}` : `<1${u.m}`;
}

// Age for "updated N ago": seconds below a minute, then minutes, hours, days.
export function formatAge(seconds: number, u: Units = { d: "d", h: "h", m: "m", s: "s" }): string {
  const s = Math.max(0, Math.floor(seconds));
  return s < 60 ? `${s}${u.s}` : s < 3600 ? `${Math.floor(s / 60)}${u.m}` : s < 86400 ? `${Math.floor(s / 3600)}${u.h}` : `${Math.floor(s / 86400)}${u.d}`;
}

export function freshness(updatedAt: number | null, now: number): { age: number; stale: boolean } | null {
  if (updatedAt == null) return null;
  const age = Math.max(0, now - updatedAt);
  return { age, stale: age > STALE_SECONDS };
}

export type WindowVM = {
  minutes: number | null; percent: number; left: number | null; used: number; tone: Tone;
  reset: boolean; // the window ended since the figure was taken; the percent is out of date
  resetsAt: number | null; remaining: number | null; elapsed: number | null;
};
export type ProviderVM = {
  id: string; plan: string | null;
  kind: "meters" | "empty" | "unsupported";
  hint: string;
  fresh: ReturnType<typeof freshness>;
  groups: { name: string | null; windows: WindowVM[] }[];
  extras: { credits?: string; costUsd?: number };
};

export function buildProviderVM(p: QuotaProvider, now: number): ProviderVM {
  const groups = (p.groups ?? [])
    .map((g) => ({
      name: g.name,
      windows: (g.windows ?? []).map((w): WindowVM => {
        const reset = hasReset(w, now), used = clampPercent(w.usedPercent);
        return {
          minutes: w.windowMinutes, percent: Math.round(used), left: leftPercent(used, reset), used, tone: toneOf(used), reset, resetsAt: w.resetsAt,
          remaining: w.resetsAt == null ? null : Math.max(0, w.resetsAt - now), elapsed: reset ? null : elapsedFraction(w, now),
        };
      }),
    }))
    .filter((g) => g.windows.length);
  const kind = p.status === "unsupported" ? "unsupported" : p.status === "ok" && groups.length ? "meters" : "empty";
  return { id: p.id, plan: p.plan, kind, hint: p.hint ?? "", fresh: freshness(p.updatedAt, now), groups, extras: p.extras ?? {} };
}
