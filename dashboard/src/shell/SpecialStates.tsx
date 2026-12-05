import { projectLabel } from "../vm/projectFilter.ts";
import { useEffect, type ReactNode } from "react";
import { useDash } from "../dash.ts";
import type { Fmt } from "../format.ts";
import type { Key } from "../i18n.tsx";
import type { Fact } from "../model.ts";
import { FILTER_KEYS, type FilterKey } from "../vm/filterChoices.ts";
import { ConsoleBoot } from "../views/console/ConsoleBoot.tsx";
import { DonutBoot } from "../views/donut/DonutBoot.tsx";
import { bootVM, emptyRangeInfo, errorInfo, scanShare, searchScope, type ScanProgress } from "../vm/specialStates.ts";
import "../styles/states.css";

const reason = { first: "bootFirst", rebuild: "bootRebuild", update: "bootUpdate" } as const;
const reset = { provider: "", project: "", model: "", effort: "", machine: "" };

type BootProps = {
  brand: ReactNode; progress: ScanProgress | null; busy: boolean; error?: string; retry: () => void;
  t: (key: Key) => string; f: Fmt;
};

export function Boot(props: BootProps) {
  const { busy, error, retry, progress, brand, t, f } = props;
  const style = document.documentElement.dataset.style;
  const failed = style !== "classic" && Boolean(error) && !busy;
  useEffect(() => {
    if (!failed) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing
        || event.ctrlKey || event.altKey || event.metaKey || event.key.toLowerCase() !== "r") return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select"))) return;
      event.preventDefault();
      retry();
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [failed, retry]);

  if (style === "classic") return <ClassicBoot {...props} />;

  const vm = bootVM(progress, busy, error);
  const title = t(vm.phase === "error" ? "loadFail" : vm.phase === "loading" ? "loading" : vm.phase === "sync" ? "bootSync" : reason[vm.reason]);
  const View = style === "donut" ? DonutBoot : ConsoleBoot;
  return <View {...{ vm, title, brand, retry, t, f }} />;
}

function ClassicBoot({ brand, progress, busy, error, retry, t, f }: BootProps) {
  const share = scanShare(progress);
  const { status, reason: detail } = errorInfo(error ?? "");
  const message = !busy ? t("loading") : !progress || progress.step === "find" ? t("bootFind")
    : progress.step === "sync" ? t("bootSync") : progress.step === "finish" ? t("bootFinish") : t(reason[progress.reason]);

  return (
    <main className="boot">
      <div className="boot-in">
        {brand}
        {error ? <div role="alert" className="special-state">
          <h1>{t("loadFail")}</h1>
          {status ? <p className="num">HTTP {status}</p> : null}
          {detail ? <p>{detail}</p> : null}
          <p>{t("loadFailHelp")}</p>
          <button type="button" className="shell-button" onClick={retry}>{t("retry")}</button>
        </div> : <div role="status" className="special-state">
          <h1>{message}</h1>
          {progress?.total && progress.step !== "sync" ? <p className="num">{f.int(progress.done)} / {f.int(progress.total)} {t("transcripts")}</p> : null}
          {share !== null ? <p className="num">{f.pct(share)}</p> : null}
          <div className={`boot-bar${share === null ? " wait" : ""}`} role="progressbar" aria-label={message}
            aria-valuenow={share === null ? undefined : Math.round(share * 100)}>
            <span style={share === null ? undefined : { width: `${share * 100}%` }} />
          </div>
        </div>}
      </div>
    </main>
  );
}

export function NoProviders({ refresh, busy }: { refresh: () => void; busy: boolean }) {
  const { t, f } = useDash();
  return (
    <section className="special-state">
      <p className="num">{f.int(0)} {t("transcripts")}</p>
      <h2>{t("noProviders")}</h2>
      <p>{t("noProvidersHelp")}</p>
      <div className="special-actions">
        <button type="button" className="shell-button" onClick={refresh} disabled={busy}>{t("refresh")}</button>
      </div>
      <details><summary>{t("configHelp")}</summary><p>{t("configHelpBody")}</p></details>
    </section>
  );
}

export function EmptyRange({ dropKey }: { dropKey?: FilterKey } = {}) {
  const { M, S, filter, t, L, f, set } = useDash();
  const { last, from, to, days } = emptyRangeInfo(M, filter);
  const active = FILTER_KEYS.filter((key) => S[key]);
  const key = dropKey && active.includes(dropKey) ? dropKey : active.at(-1);
  return (
    <section className="special-state">
      <h2>{t("nodata")}</h2>
      <p>{scopeLabel(filter.from, filter.to, S.range, f, t)}{active.length ? ` · ${active.map((key) => key === "project" ? projectLabel(M, S[key]) : S[key]).join(" · ")}` : ""}</p>
      {last ? <p>{L.lastSeen(f.dshort(last))}</p> : null}
      <div className="special-actions">
        {from && to && days ? <button type="button" className="shell-button" onClick={() => set({ range: "", from, to })}>
          {L.widenTo(f.int(days))}
        </button> : null}
        {key ? <button type="button" className="shell-button" onClick={() => set({ [key]: "" })}>{L.dropFilter(t(key))}</button> : null}
        {active.length ? <button type="button" className="shell-button" onClick={() => set(reset)}>{t("reset")}</button> : null}
      </div>
    </section>
  );
}

export function ScanError({ error, retry, busy }: { error: string; retry: () => void; busy: boolean }) {
  const { M, t, f } = useDash();
  const { file, status, reason } = errorInfo(error);
  return (
    <div className="special-scan-error">
      <div role="alert"><strong>{t("scanFail")}</strong>{file ? ` · ${file}` : ""}{reason ? <small>{reason}</small> : null}
        {M.scanned ? <small>{t("scanned")} {f.scanTime(M.scanned)}</small> : null}
      </div>
      <button type="button" className="shell-button" onClick={retry} disabled={busy}>{t("retry")}</button>
      <details><summary>{t("scanDetails")}</summary><p>{status ? `HTTP ${status} · ` : ""}{file ?? reason ?? t("scanFail")}</p></details>
    </div>
  );
}

// Each registered machine's last sync. Data copied before a failed sync stays counted, so its age is shown with the error.
export function MachineStatus() {
  const { M, t, L, f } = useDash();
  if (!M.machineStatus.length) return null;
  return (
    <ul className="machine-status" aria-label={t("machines")}>
      {M.machineStatus.map((m) => (
        <li key={m.name} data-stale={m.ok ? undefined : ""}>
          <b>{m.name}</b>
          {m.ok && m.lastSuccess ? <span>{L.machineSynced(f.scanTime(m.lastSuccess))}</span> : <>
            <span>{m.error ?? t("machineNotSynced")}</span>
            <span>{m.lastSuccess ? L.machineDataFrom(f.scanTime(m.lastSuccess)) : t("machineNoData")}</span>
          </>}
        </li>
      ))}
    </ul>
  );
}

function scopeLabel(from: string, to: string, range: string, f: Fmt, t: (key: Key) => string) {
  if (range === "all") return t("searchAll");
  return from === to ? f.dshort(from) : `${f.dshort(from)} – ${f.dshort(to)}`;
}

export function NoMatch({ facts }: { facts: Fact[] }) {
  const { M, S, filter, t, L, f, set } = useDash();
  const { total, all } = searchScope(M, facts, filter, S);
  return (
    <div className="special-state">
      <p className="num">0 / {f.int(total)} {t("shown")}</p>
      <h3>{L.noMatch(S.q.trim())}</h3>
      <p>{scopeLabel(filter.from, filter.to, S.range, f, t)}</p>
      {!!all && <p>{L.scopeAllMatches(f.int(all))}</p>}
      <div className="special-actions">
        {!!all && <button type="button" className="shell-button" onClick={() => set({ range: "all", from: "", to: "" })}>{t("searchAll")}</button>}
        <button type="button" className="shell-button" onClick={() => set({ q: "" }, { replace: true })}>{t("clear")}</button>
      </div>
    </div>
  );
}
