import * as React from "react";
import { cn } from "@/lib/utils";

export type GaugeTone = "emerald" | "cyan" | "amber" | "crimson" | "violet";

interface ChippingGaugeProps {
  label: string;
  value: number; // 0..100
  readout?: string;
  tone?: GaugeTone;
  segments?: number;
  className?: string;
}

const fillColors: Record<GaugeTone, string> = {
  emerald: "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.55)]",
  cyan: "bg-cyan-400 shadow-[0_0_8px_rgba(34,211,238,0.55)]",
  amber: "bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.55)]",
  crimson: "bg-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.55)]",
  violet: "bg-violet-400 shadow-[0_0_8px_rgba(167,139,250,0.55)]",
};

export function ChippingGauge({
  label,
  value,
  readout,
  tone = "emerald",
  segments = 12,
  className,
}: ChippingGaugeProps) {
  const clamped = Math.max(0, Math.min(100, value));
  const [trailValue, setTrailValue] = React.useState(clamped);

  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      setTrailValue(clamped);
    }, 320);
    return () => window.clearTimeout(timer);
  }, [clamped]);

  const activeSegments = Math.round((clamped / 100) * segments);
  const trailSegments = Math.round((trailValue / 100) * segments);

  return (
    <div className={cn("space-y-1.5", className)}>
      <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
        <span className="uppercase tracking-wider text-slate-400">{label}</span>
        <span className="tabular-nums font-semibold text-slate-200">
          {readout ?? `${Math.round(clamped)}%`}
        </span>
      </div>
      <div
        role="progressbar"
        aria-valuenow={Math.round(clamped)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={label}
        className="grid gap-1 rounded border border-cyan-400/15 bg-[#07090f] p-1"
        style={{ gridTemplateColumns: `repeat(${segments}, minmax(0, 1fr))` }}
      >
        {Array.from({ length: segments }).map((_, idx) => {
          const isActive = idx < activeSegments;
          const isTrailingChip = !isActive && idx < trailSegments;
          return (
            <div
              key={idx}
              className={cn(
                "h-2 rounded-[1px] transition-all duration-200",
                isActive
                  ? fillColors[tone]
                  : isTrailingChip
                    ? "bg-amber-400/75"
                    : "bg-slate-800/80"
              )}
            />
          );
        })}
      </div>
    </div>
  );
}
