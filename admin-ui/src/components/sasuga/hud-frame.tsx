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
  online: "border-emerald-400/30 shadow-[0_0_24px_rgba(52,211,153,0.06)]",
  warn: "border-amber-400/35 shadow-[0_0_24px_rgba(251,191,36,0.07)]",
  offline: "border-rose-500/35 shadow-[0_0_24px_rgba(244,63,94,0.07)]",
  neutral: "border-cyan-400/20 shadow-[0_0_24px_rgba(34,211,238,0.05)]",
};

const cornerColor: Record<HudStatus, string> = {
  online: "border-emerald-400/80",
  warn: "border-amber-400/85",
  offline: "border-rose-400/85",
  neutral: "border-cyan-400/75",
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
  return (
    <section
      className={cn(
        "relative min-w-0 rounded-md border bg-[#0d111a]/95 backdrop-blur-xs",
        statusBorder[status],
        className
      )}
      {...props}
    >
      {/* Tactical corner brackets */}
      <span
        aria-hidden="true"
        className={cn("pointer-events-none absolute -left-px -top-px h-2.5 w-2.5 border-l-2 border-t-2", cornerColor[status])}
      />
      <span
        aria-hidden="true"
        className={cn("pointer-events-none absolute -right-px -top-px h-2.5 w-2.5 border-r-2 border-t-2", cornerColor[status])}
      />
      <span
        aria-hidden="true"
        className={cn("pointer-events-none absolute -bottom-px -left-px h-2.5 w-2.5 border-b-2 border-l-2", cornerColor[status])}
      />
      <span
        aria-hidden="true"
        className={cn("pointer-events-none absolute -bottom-px -right-px h-2.5 w-2.5 border-b-2 border-r-2", cornerColor[status])}
      />

      {(title || tag || rightSlot) && (
        <header
          className={cn(
            "flex flex-wrap items-center justify-between gap-2 px-4 py-2.5",
            !collapsed && "border-b border-cyan-400/12"
          )}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {tag ? (
              <span className="rounded border border-cyan-400/30 bg-cyan-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-widest text-cyan-300">
                {tag}
              </span>
            ) : null}
            <div className="min-w-0">
              {title ? (
                <h2 className="truncate font-mono text-xs font-semibold uppercase tracking-wider text-slate-100">
                  {title}
                </h2>
              ) : null}
              {subtitle ? (
                <p className="truncate text-[11px] text-slate-400">{subtitle}</p>
              ) : null}
            </div>
          </div>
          {rightSlot ? <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{rightSlot}</div> : null}
        </header>
      )}

      {!collapsed && <div className="p-4">{children}</div>}
    </section>
  );
}
