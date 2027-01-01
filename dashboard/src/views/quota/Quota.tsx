import { useCallback, useEffect, useRef, useState } from "react";
import { getJson } from "../../api.ts";
import { useDash } from "../../dash.ts";
import { buildProviderVM, clampPercent, formatAge, formatDuration, providerKey, refreshAgyAccounts, replaceProvider, windowLabel, type QuotaPayload, type QuotaProvider, type WindowVM } from "../../vm/quota.ts";
import "./quota.css";

const POLL_MS = 10_000;
const COLOR: Record<string, string> = { claude: "--prov-claude", codex: "--prov-codex", agy: "--prov-antigravity" };
const NAME: Record<string, string> = { claude: "Claude", codex: "Codex", agy: "agy" };
const nowSeconds = () => Date.now() / 1000;

type RefreshFailure = { code: string; raw: string };

// The Quota view of every theme. Mounted only while its tab is open, so the 10 s poll of the local file read stops with it.
export function Quota() {
  const { L, t } = useDash();
  const [providers, setProviders] = useState<QuotaProvider[] | null>(null);
  const [error, setError] = useState("");
  const [now, setNow] = useState(nowSeconds);
  const [busyKeys, setBusyKeys] = useState<Record<string, boolean>>({});
  const [failures, setFailures] = useState<Record<string, RefreshFailure>>({});
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const load = useCallback(() => {
    getJson<QuotaPayload>("/api/quota").then((d) => { setProviders(d.providers); setError(""); }, (e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    load();
    const id = setInterval(() => { if (!document.hidden) load(); }, POLL_MS);
    return () => clearInterval(id);
  }, [load]);
  useEffect(() => {
    const id = setInterval(() => { if (!document.hidden) setNow(nowSeconds()); }, 1000);
    return () => clearInterval(id);
  }, []);

  const refreshAllAgy = () => {
    if (!providers) return;
    void refreshAgyAccounts(
      providers,
      (url, init) => getJson<QuotaProvider | { error: string; code?: string }>(url, init),
      {
        onStart: (key) => {
          if (!alive.current) return;
          setBusyKeys((cur) => ({ ...cur, [key]: true }));
          setFailures((cur) => {
            if (!Object.hasOwn(cur, key)) return cur;
            const next = { ...cur };
            delete next[key];
            return next;
          });
        },
        onSuccess: (_key, next) => {
          if (!alive.current) return;
          setProviders((cur) => (cur ? replaceProvider(cur, next) : cur));
        },
        onError: (key, code, raw) => {
          // Only the code picks the sentence; the raw server text stays out of the page (see the title below)
          if (!alive.current) return;
          setFailures((cur) => ({ ...cur, [key]: { code, raw } }));
        },
        onDone: (key) => {
          if (!alive.current) return;
          setBusyKeys((cur) => ({ ...cur, [key]: false }));
        },
      },
    );
  };

  const multiAgy = (providers?.filter((p) => p.id === "agy").length ?? 0) > 1;

  return (
    <div className="quota">
      <p className="quota-sub">{t("quotaSub")}</p>
      {error && <p className="quota-error" role="alert">{L.quotaLoadError(error)}</p>}
      {providers == null ? (!error && <p className="quota-sub">{t("quotaLoading")}</p>)
        : providers.length ? <div className="quota-grid">{providers.map((p) => {
          const key = providerKey(p);
          return <ProviderCard key={key} p={p} now={now} multiAgy={multiAgy} busy={!!busyKeys[key]} failure={failures[key]} onRefresh={refreshAllAgy} />;
        })}</div>
        : <p className="quota-sub">{t("quotaNone")}</p>}
      <p className="quota-foot">{t("quotaFoot")}</p>
    </div>
  );
}

function ProviderCard({ p, now, multiAgy, busy, failure, onRefresh }: {
  p: QuotaProvider; now: number; multiAgy: boolean; busy: boolean; failure?: RefreshFailure; onRefresh: () => void;
}) {
  const { L, t, f } = useDash();
  const vm = buildProviderVM(p, now);
  const stale = vm.kind === "meters" && vm.fresh?.stale;
  const units = L.quotaUnits;
  const accountLabel = p.id === "agy" && multiAgy ? (p.account ? (p.label ?? p.account) : t("quotaHostAccount")) : null;
  const isPathLabel = !!accountLabel && !!p.account && accountLabel.includes("/");
  return (
    <section className={`quota-card${vm.kind !== "meters" ? " quota-muted" : ""}${stale ? " quota-stale" : ""}`} style={{ "--c": `var(${COLOR[p.id] ?? "--prov-unknown"})` } as React.CSSProperties}>
      <header>
        <i className="quota-dot" aria-hidden="true" />
        <div className="quota-title">
          <h2>{NAME[p.id] ?? p.id}</h2>
          {accountLabel && <span className={`quota-account${isPathLabel ? " quota-account-path" : ""}`} title={accountLabel}>{isPathLabel ? <bdi>{accountLabel}</bdi> : accountLabel}</span>}
        </div>
        {vm.plan && <span className="quota-badge">{vm.plan}</span>}
        {p.id === "agy" && vm.kind !== "unsupported" && (
          <button type="button" className={`shell-button quota-refresh${vm.plan ? "" : " quota-push"}`} onClick={onRefresh} disabled={busy} aria-busy={busy}>
            {busy && <span className="quota-spin" aria-hidden="true" />}{t(busy ? "quotaRefreshing" : "quotaRefresh")}
          </button>
        )}
      </header>
      {vm.kind === "meters" ? vm.groups.map((g, i) => (
        <div className="quota-group" key={i}>
          {g.name && <h3>{g.name}</h3>}
          {g.windows.map((w, j) => <Meter key={j} w={w} />)}
        </div>
      )) : <div className="quota-empty">
        <strong>{t(vm.kind === "unsupported" ? "quotaUnsupported" : "quotaEmpty")}</strong>
        {vm.hint && <p>{L.quotaHint(vm.hint)}</p>}
      </div>}
      {vm.kind === "meters" && (vm.extras.credits != null || vm.extras.costUsd != null) && <div className="quota-extras">
        {vm.extras.credits != null && <div><span>{t("quotaCredits")}</span><b>{L.quotaCreditsValue(vm.extras.credits)}</b></div>}
        {vm.extras.costUsd != null && <div><span>{t("quotaCost")}</span><b>{f.usd(vm.extras.costUsd)}</b></div>}
      </div>}
      {failure != null && <p className="quota-error" role="alert" title={failure.raw || undefined}>{L.quotaRefreshError(failure.code)}</p>}
      {vm.fresh && <div className="quota-fresh">
        <i className="quota-fdot" aria-hidden="true" />
        <span>{L.quotaUpdated(formatAge(vm.fresh.age, units))}</span>
        {vm.fresh.stale && <span className="quota-tag">{t("quotaStale")}</span>}
      </div>}
    </section>
  );
}

function Meter({ w }: { w: WindowVM }) {
  const { L, t, f } = useDash();
  const units = L.quotaUnits;
  const label = windowLabel(w.minutes, L.quotaWindowUnits);
  const at = w.resetsAt == null ? "" : L.quotaAt(new Intl.DateTimeFormat(f.locale, sameDay(w.resetsAt) ? { hour: "2-digit", minute: "2-digit" } : { weekday: "short", hour: "2-digit", minute: "2-digit" }).format(w.resetsAt * 1000));
  return (
    <div className={`quota-meter quota-${w.reset ? "reset" : w.tone}`}>
      <div className="quota-top">
        <span className="quota-label">{label}</span>
        <span className="quota-pct" aria-label={w.reset ? undefined : L.quotaUsed(w.percent)}>{w.reset ? "—" : <>{w.percent}<small>%</small></>}</span>
      </div>
      <div className="quota-track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={w.reset ? undefined : w.percent}>
        {!w.reset && <div className="quota-fill" style={{ width: `${clampPercent(w.used)}%` }} />}
        {w.elapsed != null && <i className="quota-marker" style={{ left: `${w.elapsed * 100}%` }} title={t("quotaElapsed")} />}
      </div>
      <div className="quota-foot-row">
        {w.reset ? <span>{t("quotaResetNote")}</span>
          : <><span>{L.quotaUsed(w.percent)} · {L.quotaLeft(w.left ?? 0)}</span><span>{w.remaining != null ? L.quotaIn(formatDuration(w.remaining, units)) : ""}</span><span>{at}</span></>}
      </div>
    </div>
  );
}

const sameDay = (epoch: number) => new Date(epoch * 1000).toDateString() === new Date().toDateString();
