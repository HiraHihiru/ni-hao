import * as React from "react";
import { cn } from "@/lib/utils";

export type HudStatus = "online" | "warn" | "offline" | "neutral";

interface HudFrameProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  tag?: string;
  status?: HudStatus;
  rightSlot?: React.ReactNode;
  collapsed?: boolean;
}

const statusBorder: Record<HudStatus, string> = {
  online: "border-default",
  warn: "border-warn-border",
  offline: "border-danger-border",
  neutral: "border-default",
};

const statusDot: Record<HudStatus, string | null> = {
  online: "bg-success-dot",
  warn: "bg-warn-dot",
  offline: "bg-danger-dot",
  neutral: null,
};

export function HudFrame({
  title,
  subtitle,
  tag,
  status = "neutral",
  rightSlot,
  collapsed = false,
  className,
  children,
  ...props
}: HudFrameProps) {
  const dot = statusDot[status];
  return (
    <section
      className={cn(
        "relative min-w-0 rounded-xl border bg-surface shadow-[var(--shadow-card)]",
        statusBorder[status],
        className
      )}
      {...props}
    >
      {(title || tag || rightSlot) && (
        <header
          className={cn(
            "flex flex-wrap items-center justify-between gap-2 px-4 py-3",
            !collapsed && "border-b border-default"
          )}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {dot ? <span aria-hidden="true" className={cn("h-2 w-2 shrink-0 rounded-full", dot)} /> : null}
            {tag ? (
              <span className="shrink-0 rounded-md bg-subtle px-1.5 py-0.5 text-[11px] font-medium text-muted">
                {tag}
              </span>
            ) : null}
            <div className="min-w-0">
              {title ? (
                <h2 className="truncate text-[15px] font-semibold text-primary">{title}</h2>
              ) : null}
              {subtitle ? <p className="truncate text-xs text-muted">{subtitle}</p> : null}
            </div>
          </div>
          {rightSlot ? (
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{rightSlot}</div>
          ) : null}
        </header>
      )}

      {!collapsed && <div className="p-4">{children}</div>}
    </section>
  );
}
