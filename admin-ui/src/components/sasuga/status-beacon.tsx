import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export type BeaconTone = "online" | "warn" | "offline" | "info" | "violet";

interface StatusBeaconProps {
  label: string;
  tone?: BeaconTone;
  icon?: LucideIcon;
  pulse?: boolean;
  className?: string;
}

const toneClasses: Record<BeaconTone, { pill: string; dot: string }> = {
  online: {
    pill: "border-emerald-400/40 bg-emerald-500/10 text-emerald-200",
    dot: "bg-emerald-400",
  },
  warn: {
    pill: "border-amber-400/40 bg-amber-500/10 text-amber-200",
    dot: "bg-amber-400",
  },
  offline: {
    pill: "border-rose-500/45 bg-rose-500/10 text-rose-200",
    dot: "bg-rose-400",
  },
  info: {
    pill: "border-cyan-400/40 bg-cyan-500/10 text-cyan-200",
    dot: "bg-cyan-400",
  },
  violet: {
    pill: "border-violet-400/40 bg-violet-500/10 text-violet-200",
    dot: "bg-violet-400",
  },
};

export function StatusBeacon({
  label,
  tone = "info",
  icon: Icon,
  pulse = true,
  className,
}: StatusBeaconProps) {
  const styles = toneClasses[tone];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-2 rounded-full border px-2.5 py-1 font-mono text-[11px] font-semibold uppercase tracking-wider",
        styles.pill,
        className
      )}
    >
      <span className="relative flex h-2 w-2 items-center justify-center">
        {pulse && (
          <span
            className={cn(
              "animate-hud-pulse-ring absolute inline-flex h-full w-full rounded-full",
              styles.dot
            )}
          />
        )}
        <span className={cn("relative inline-flex h-2 w-2 rounded-full", styles.dot)} />
      </span>
      {Icon ? <Icon className="h-3.5 w-3.5" /> : null}
      <span>{label}</span>
    </span>
  );
}
