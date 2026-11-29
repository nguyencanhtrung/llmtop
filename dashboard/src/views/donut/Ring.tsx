import type { ReactNode } from "react";

export type RingSegment = { label: string; color: string; value: number };

export function Ring({ segments, children }: { segments: RingSegment[]; children: ReactNode }) {
  const total = segments.reduce((sum, segment) => sum + segment.value, 0);
  let offset = 0;
  return (
    <div className="donut-ring">
      <svg viewBox="0 0 100 100" aria-hidden="true">
        <circle cx="50" cy="50" r="40" fill="none" stroke="var(--track)" strokeWidth="15" />
        {segments.map(({ label, color, value }, index) => {
          const length = total ? value / total * 100 : 0;
          const start = offset;
          offset += length;
          return length > 0 ? <circle key={index} cx="50" cy="50" r="40" fill="none" pathLength="100"
            transform="rotate(-90 50 50)" stroke={`var(${color})`} strokeWidth="15"
            strokeDasharray={`${length} ${100 - length}`} strokeDashoffset={-start}><title>{label}</title></circle> : null;
        })}
      </svg>
      <div className="donut-ring-summary">{children}</div>
    </div>
  );
}


export function RingValue({ value }: { value: string }) {
  // The mono glyphs take about 0.6 em each. Leave space for the curved sides of the ring.
  return <strong className="num" style={{ fontSize: `min(var(--ring-value-max, var(--fs-kpi-lead)), ${150 / value.length}cqi)` }}>{value}</strong>;
}
