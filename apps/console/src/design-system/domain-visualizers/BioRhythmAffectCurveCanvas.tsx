import type { ReactElement } from "react";
import type { LiveHomeostasisSample } from "../../live-snapshot.js";

export interface BioRhythmAffectCurveCanvasProps {
  readonly samples: readonly LiveHomeostasisSample[];
  readonly currentHour?: number;
  readonly onHourSelect?: (hour: number) => void;
}

const lineFor = (samples: readonly LiveHomeostasisSample[], key: keyof Omit<LiveHomeostasisSample, "hour">) =>
  samples.map((sample, index) => `${index ? "L" : "M"}${12 + sample.hour * 11} ${62 - sample[key] * 45}`).join(" ");

export function BioRhythmAffectCurveCanvas({ samples, currentHour, onHourSelect }: BioRhythmAffectCurveCanvasProps): ReactElement {
  const markerX = currentHour === undefined ? undefined : 12 + currentHour * 11;
  return <section style={{ display: "grid", gap: 12, padding: 16, border: "var(--kernelbrand-border-subtle)", borderRadius: 14, background: "var(--kernelbrand-surface-main-card)" }}>
    <header><strong>未来 24 小时状态预测</strong></header>
    <svg viewBox="0 0 288 124" role="img" aria-label="节律、即时情绪与基准心境预测" style={{ width: "100%", background: "var(--kernelbrand-surface-container-low)", borderRadius: 8 }}>
      {[17, 62, 107].map((y) => <path key={y} d={`M12 ${y}H276`} stroke="color-mix(in oklch, var(--kernelbrand-accent), transparent 86%)" strokeWidth="1" />)}
      <path d={lineFor(samples, "circadian")} fill="none" stroke="var(--kernelbrand-accent)" strokeWidth="2.4" />
      <path d={lineFor(samples, "fastAffect")} fill="none" stroke="#f59e0b" strokeWidth="1.7" />
      <path d={lineFor(samples, "slowAffect")} fill="none" stroke="#8b5cf6" strokeWidth="1.7" strokeDasharray="4 3" />
      {markerX !== undefined && <path d={`M${markerX} 12V112`} stroke="var(--kernelbrand-accent)" strokeDasharray="3 3" opacity=".45" />}
      {onHourSelect && samples.map((sample) => <circle key={sample.hour} cx={12 + sample.hour * 11} cy="112" r="5" fill="transparent" onClick={() => onHourSelect(sample.hour)} style={{ cursor: "pointer" }} />)}
    </svg>
    <div style={{ display: "flex", gap: 12, flexWrap: "wrap", fontSize: 12 }}><span>● 作息节律</span><span style={{ color: "#f59e0b" }}>● 即时情绪</span><span style={{ color: "#8b5cf6" }}>● 基准心境</span>{currentHour !== undefined && <span>{currentHour}:00</span>}</div>
  </section>;
}
