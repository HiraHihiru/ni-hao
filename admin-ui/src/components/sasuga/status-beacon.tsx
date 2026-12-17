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
    pill: "border-success-border bg-success-bg text-success-text",
    dot: "bg-success-dot",
  },
  warn: {
    pill: "border-warn-border bg-warn-bg text-warn-text",
    dot: "bg-warn-dot",
  },
  offline: {
    pill: "border-danger-border bg-danger-bg text-danger-text",
    dot: "bg-danger-dot",
  },
  info: {
    pill: "border-info-border bg-info-bg text-info-text",
    dot: "bg-info-dot",
  },
  violet: {
    pill: "border-violet-border bg-violet-bg text-violet-text",
    dot: "bg-violet-dot",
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
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium",
        styles.pill,
        className
      )}
    >
      <span className="relative flex h-1.5 w-1.5 items-center justify-center" aria-hidden="true">
        {pulse && tone === "online" && (
          <span
            className={cn(
              "animate-hud-pulse-ring absolute inline-flex h-full w-full rounded-full",
              styles.dot
            )}
          />
        )}
        <span className={cn("relative inline-flex h-1.5 w-1.5 rounded-full", styles.dot)} />
      </span>
      {Icon ? <Icon className="h-3.5 w-3.5" /> : null}
      <span>{label}</span>
    </span>
  );
}
