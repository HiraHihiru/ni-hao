import * as React from "react";
import { AlertTriangle, CheckCircle2, Info, Loader2, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";

export type StatusBannerTone = "error" | "warn" | "success" | "info" | "loading";
export type StatusBannerPoliteness = "polite" | "assertive";

export interface StatusBannerProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  tone: StatusBannerTone;
  title?: React.ReactNode;
  detail?: React.ReactNode;
  actions?: React.ReactNode;
  politeness?: StatusBannerPoliteness;
  icon?: React.ReactNode | false;
}

const TONE_STYLES: Record<
  StatusBannerTone,
  {
    container: string;
    icon: typeof Info;
    iconClassName: string;
    defaultRole: "alert" | "status";
  }
> = {
  error: {
    container: "border-danger-border bg-danger-bg text-danger-text",
    icon: XCircle,
    iconClassName: "mt-0.5 h-4 w-4 shrink-0",
    defaultRole: "alert",
  },
  warn: {
    container: "border-warn-border bg-warn-bg text-warn-text",
    icon: AlertTriangle,
    iconClassName: "mt-0.5 h-4 w-4 shrink-0",
    defaultRole: "alert",
  },
  success: {
    container: "border-success-border bg-success-bg text-success-text",
    icon: CheckCircle2,
    iconClassName: "mt-0.5 h-4 w-4 shrink-0",
    defaultRole: "status",
  },
  info: {
    container: "border-info-border bg-info-bg text-info-text",
    icon: Info,
    iconClassName: "mt-0.5 h-4 w-4 shrink-0",
    defaultRole: "status",
  },
  loading: {
    container: "border-default bg-surface text-secondary",
    icon: Loader2,
    iconClassName: "mt-0.5 h-4 w-4 shrink-0 animate-spin text-accent-fg",
    defaultRole: "status",
  },
};

export function StatusBanner({
  tone,
  title,
  detail,
  actions,
  politeness,
  icon,
  className,
  children,
  ...props
}: StatusBannerProps) {
  const style = TONE_STYLES[tone];
  const DefaultIcon = style.icon;
  const role =
    politeness === "assertive"
      ? "alert"
      : politeness === "polite"
        ? "status"
        : style.defaultRole;

  const live = role === "alert" ? "assertive" : "polite";

  return (
    <div
      role={role}
      aria-live={live}
      aria-atomic="true"
      className={cn(
        "flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs",
        style.container,
        className
      )}
      {...props}
    >
      {icon === false ? null : icon !== undefined ? (
        <span aria-hidden="true" className="shrink-0">
          {icon}
        </span>
      ) : (
        <DefaultIcon aria-hidden="true" className={style.iconClassName} />
      )}
      <div className="min-w-0 flex-1">
        {title !== undefined && title !== null ? (
          <div className="font-semibold">{title}</div>
        ) : null}
        {detail !== undefined && detail !== null ? (
          <div className={cn(title !== undefined && title !== null && "mt-0.5 text-[11px] opacity-90")}>
            {detail}
          </div>
        ) : null}
        {children !== undefined && children !== null ? (
          <div className={cn((title !== undefined && title !== null) || (detail !== undefined && detail !== null) ? "mt-1" : "")}>
            {children}
          </div>
        ) : null}
        {actions !== undefined && actions !== null ? (
          <div className="mt-2 flex flex-wrap items-center gap-2">{actions}</div>
        ) : null}
      </div>
    </div>
  );
}
