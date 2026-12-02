import type { ReactNode } from "react";
import type { Fmt } from "../../format.ts";
import type { Key } from "../../i18n.tsx";
import type { BootVM } from "../../vm/specialStates.ts";
import "./donut-boot.css";

const chips = ["bootChipFind", "bootChipRead", "bootChipTotal"] as const;
const activeStep = { loading: 0, sync: 0, find: 0, read: 1, finish: 2, error: -1 } as const;

export function DonutBoot({ brand, vm, retry, t, f, title }: {
  brand: ReactNode; vm: BootVM; retry: () => void; t: (key: Key) => string; f: Fmt; title: string;
}) {
  const { phase, reason, share, done, total, mb, mbTotal, status, detail } = vm;
  const failed = phase === "error";
  const finding = phase === "loading" || phase === "find";
  const step = activeStep[phase];

  return (
    <main className="donut-boot">
      <div className="donut-boot-content">
        {brand}
        <div className="donut-boot-card" data-phase={phase} role={failed ? "alert" : "status"}
          aria-live={failed ? undefined : "off"}>
          <div className="donut-boot-ring">
            <svg viewBox="0 0 200 200" role={failed ? undefined : "progressbar"}
              aria-hidden={failed || undefined} aria-label={failed ? undefined : title}
              aria-valuenow={failed || share === null ? undefined : share * 100}>
              <circle className="donut-boot-track" cx="100" cy="100" r="80" />
              <circle className="donut-boot-arc" cx="100" cy="100" r="80" pathLength="100"
                data-wait={!failed && share === null ? "" : undefined}
                strokeDasharray={failed || share === 1 ? undefined : `${share === null ? 22 : share * 100} 100`}
                visibility={!failed && share === 0 ? "hidden" : undefined} />
            </svg>
            <div className="donut-boot-ring-text">
              {failed ? <>
                <span className="donut-boot-error-mark" aria-hidden="true">!</span>
                {status ? <span className="donut-boot-count">HTTP {status}</span> : null}
              </> : <>
                <span className="donut-boot-label">{t(finding ? "bootFinding" : "transcripts")}</span>
                <span className="donut-boot-percent">{share === null ? "…" : f.pct(share)}</span>
                {phase === "finish" ? <span className="donut-boot-count">{t("bootTotalling")}</span>
                  : phase === "read" && done !== null && total !== null
                    ? <span className="donut-boot-count">{f.int(done)} / {f.int(total)}</span> : null}
              </>}
            </div>
          </div>
          <h1 aria-live={failed ? undefined : "polite"}>{title}</h1>
          <ol className="donut-boot-steps">
            {chips.map((chip, index) => (
              <li key={chip}>
                <span data-done={step > index || undefined} aria-current={step === index ? "step" : undefined}>
                  {step > index ? "✓ " : ""}{t(chip)}
                </span>
              </li>
            ))}
          </ol>
          {phase === "read" && mb !== null && mbTotal !== null
            ? <p className="donut-boot-bytes">{f.int(mb)} MB / {f.int(mbTotal)} MB</p> : null}
          {phase === "find" && reason === "first" ? <p className="donut-boot-hint">{t("bootHint")}</p> : null}
          {failed ? <>
            {detail ? <p className="donut-boot-help">{detail}</p> : null}
            <p className="donut-boot-help">{t("loadFailHelp")}</p>
            <button type="button" className="donut-boot-retry" onClick={retry} aria-keyshortcuts="R">{t("retry")}</button>
          </> : null}
        </div>
      </div>
    </main>
  );
}
