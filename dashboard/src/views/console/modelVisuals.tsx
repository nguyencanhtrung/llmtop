import type { CSSProperties } from "react";
import { tip, type TipRow } from "../../ui.tsx";
import "./models-subagents.css";

type Band = { share: number; color: string; label: string; value: string };

export function ModelDot({ color }: { color: string }) {
  return <i className="console-model-dot" aria-hidden="true" style={{ background: `var(${color})` }} />;
}

export function ModelBands({ label, bands }: { label: string; bands: Band[] }) {
  const visible = bands.filter((band) => band.share > 0);
  const rows = visible.map((band): TipRow => [band.color, band.label, band.value]);
  return (
    <span className="console-model-bands" role={visible.length ? "img" : undefined} tabIndex={visible.length ? 0 : undefined}
      data-tip={visible.length ? tip(label, rows) : undefined}
      aria-label={visible.length ? `${label}: ${visible.map(({ label, value }) => `${label} ${value}`).join(", ")}` : undefined}>
      {visible.map((band, i) => (
        <i key={i} className="bar-fill" aria-hidden="true"
          style={{ flexBasis: `${band.share * 100}%`, "--c": `var(${band.color})` } as CSSProperties} />
      ))}
    </span>
  );
}

export function effortColor(effort: number) {
  return effort >= 0 && effort < 4 ? `--effort-${effort + 1}` : "--req-weak";
}
