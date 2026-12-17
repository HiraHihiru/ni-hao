import { cn } from "@/lib/utils";

export type GaugeTone = "emerald" | "cyan" | "amber" | "crimson" | "violet";

interface ChippingGaugeProps {
  label: string;
  value: number; // 0..100
  readout?: string;
  tone?: GaugeTone;
  /** @deprecated 保留以兼容旧调用，进度条已改为平滑连续样式。 */
  segments?: number;
  className?: string;
}

const fillColors: Record<GaugeTone, string> = {
  emerald: "bg-success-dot",
  cyan: "bg-info-dot",
  amber: "bg-warn-dot",
  crimson: "bg-danger-dot",
  violet: "bg-violet-dot",
};

export function ChippingGauge({ label, value, readout, tone = "emerald", className }: ChippingGaugeProps) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));

  return (
    <div className={cn("space-y-1.5", className)}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-secondary">{label}</span>
        <span className="font-medium tabular-nums text-primary">
          {readout ?? `${Math.round(clamped)}%`}
        </span>
      </div>
      <div
        role="progressbar"
        aria-valuenow={Math.round(clamped)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={label}
        className="h-2 w-full overflow-hidden rounded-full bg-subtle"
      >
        <div
          className={cn("h-full rounded-full transition-[width] duration-500 ease-out", fillColors[tone])}
          style={{ width: `${clamped}%` }}
        />
      </div>
    </div>
  );
}
