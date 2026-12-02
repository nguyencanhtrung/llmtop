import type { ReactNode } from "react";
import type { Fmt } from "../../format.ts";
import type { Key } from "../../i18n.tsx";
import type { BootVM } from "../../vm/specialStates.ts";
import "./console-boot.css";

const commands = { first: "scan --first", rebuild: "scan --rebuild", update: "scan" };
const stepMarks = { done: "[✓]", active: "[▸]", pending: "[ ]" };

export function ConsoleBoot({ brand, vm, retry, t, f, title }: {
  brand: ReactNode;
  vm: BootVM;
  retry: () => void;
  t: (key: Key) => string;
  f: Fmt;
  title: string;
}) {
  const { phase, reason, share, done, total, mb, mbTotal, status, detail } = vm;
  const failed = phase === "error";
  const finding = phase === "loading" || phase === "find";
  const activeStep = phase === "finish" ? 2 : phase === "read" ? 1 : 0;
  const steps = [
    { label: t(finding ? "bootFind" : "bootStepFind"), value: total == null ? "" : `${f.int(total)} ${t("bootFiles")}` },
    { label: t("bootStepRead"), value: activeStep > 0 && done != null && total != null ? `${f.int(done)} / ${f.int(total)}` : "" },
    { label: t(phase === "finish" ? "bootFinish" : "bootStepTotal") },
  ];

  return (
    <main className="console-boot">
      <div className="console-boot-inner">
        {brand}
        <div className="console-boot-panel" role={failed ? "alert" : "status"} aria-live={failed ? undefined : "off"}>
          <p className="console-boot-command">
            <strong aria-hidden="true">❯</strong> {commands[reason]}{!failed && <span className="console-boot-cursor" aria-hidden="true" />}
          </p>
          <h1 aria-live={failed ? undefined : "polite"}>{title}</h1>
          {failed ? <>
            <div className="console-boot-row console-boot-error-row">
              <strong aria-hidden="true">[✗]</strong><span>{t("bootLoadData")}</span>
              {status && <span>HTTP {status}</span>}
            </div>
            {detail ? <p className="console-boot-help">{detail}</p> : null}
            <p className="console-boot-help">{t("loadFailHelp")}</p>
            <div className="console-boot-actions">
              <button type="button" className="console-boot-retry" onClick={retry} aria-keyshortcuts="R">{t("retry")}</button>
              <span aria-hidden="true"><kbd>R</kbd> {t("retry")}</span>
            </div>
          </> : <>
            <ol className="console-boot-steps">
              {steps.map(({ label, value }, index) => {
                const state = index < activeStep ? "done" : index === activeStep ? "active" : "pending";
                return <li key={index} className="console-boot-row" data-state={state} aria-current={state === "active" ? "step" : undefined}>
                  <strong aria-hidden="true">{stepMarks[state]}</strong><span>{label}</span><span>{value}</span>
                </li>;
              })}
            </ol>
            <div className="console-boot-meter">
              <span aria-hidden="true">[</span>
              <div className="console-boot-track" role="progressbar" aria-label={title}
                aria-valuenow={share === null ? undefined : Math.round(share * 100)}>
                <span className="console-boot-fill" style={share === null ? undefined : { width: `${share * 100}%` }} />
              </div>
              <span aria-hidden="true">]</span>
              <strong aria-hidden="true">{share === null ? "…" : f.pct(share)}</strong>
            </div>
            {phase === "read" && mb != null && mbTotal != null && (
              <p className="console-boot-bytes">{f.int(mb)} MB / {f.int(mbTotal)} MB</p>
            )}
          </>}
        </div>
      </div>
    </main>
  );
}
