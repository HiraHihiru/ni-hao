import * as React from "react";
import { AlertTriangle, CheckCircle2, Info, Loader2, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { useOptionalLiveAnnouncer } from "@/components/ui/live-announcer";

export type StatusBannerTone = "error" | "warn" | "success" | "info" | "loading";
export type StatusBannerPoliteness = "polite" | "assertive";

export interface StatusBannerProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  tone: StatusBannerTone;
  title?: React.ReactNode;
  detail?: React.ReactNode;
  actions?: React.ReactNode;
  actionsLayout?: "stacked" | "responsive";
  politeness?: StatusBannerPoliteness;
  icon?: React.ReactNode | false;
  /**
   * Whether to announce this banner's text to assistive technologies on mount
   * and message change. Defaults to `true`. Set to `false` for static
   * informational banners that should not auto-announce on initial page load.
   */
  announce?: boolean;
  /**
   * Optional identity token (such as a probe result object or request counter)
   * that triggers a fresh announcement when changed, even if the banner text
   * is identical and React batched an intermediate unmount.
   */
  announceKey?: unknown;
}

function extractAnnouncementText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") {
    return "";
  }
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractAnnouncementText).filter(Boolean).join(" ");
  }
  if (React.isValidElement<{ children?: React.ReactNode; "aria-hidden"?: boolean | "true" | "false" }>(node)) {
    const ariaHidden = node.props["aria-hidden"];
    if (ariaHidden === true || ariaHidden === "true") {
      return "";
    }
    return extractAnnouncementText(node.props.children);
  }
  return "";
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
  actionsLayout = "stacked",
  politeness,
  icon,
  announce = true,
  announceKey,
  className,
  children,
  ...props
}: StatusBannerProps) {
  const announcer = useOptionalLiveAnnouncer();
  const style = TONE_STYLES[tone];
  const DefaultIcon = style.icon;
  const role =
    politeness === "assertive"
      ? "alert"
      : politeness === "polite"
        ? "status"
        : style.defaultRole;
  const live: StatusBannerPoliteness = role === "alert" ? "assertive" : "polite";

  const announcementText = [
    extractAnnouncementText(title),
    extractAnnouncementText(detail),
    extractAnnouncementText(children),
  ]
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" ");

  React.useEffect(() => {
    if (!announcer || !announce || !announcementText) return;
    announcer.announce(announcementText, live);
  }, [announcer, announce, announcementText, live, announceKey]);

  const isResponsiveActions =
    actionsLayout === "responsive" && actions !== undefined && actions !== null;

  const iconNode =
    icon === false ? null : icon !== undefined ? (
      <span aria-hidden="true" className="shrink-0">
        {icon}
      </span>
    ) : (
      <DefaultIcon aria-hidden="true" className={style.iconClassName} />
    );

  const contentNode = (
    <div className="min-w-0 flex-1">
      {title !== undefined && title !== null ? (
        <div className="font-semibold">{title}</div>
      ) : null}
      {detail !== undefined && detail !== null ? (
        <div className={cn(title !== undefined && title !== null && "mt-0.5 text-[11px]")}>
          {detail}
        </div>
      ) : null}
      {children !== undefined && children !== null ? (
        <div className={cn((title !== undefined && title !== null) || (detail !== undefined && detail !== null) ? "mt-1" : "")}>
          {children}
        </div>
      ) : null}
      {!isResponsiveActions && actions !== undefined && actions !== null ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">{actions}</div>
      ) : null}
    </div>
  );

  // When LiveAnnouncerProvider is mounted, speech is routed exclusively through
  // its permanent sr-only regions to avoid missed mounts and duplicate speech.
  // Outside LiveAnnouncerProvider, fall back to inline live attributes unless
  // announcement is explicitly disabled via announce={false}.
  const inlineLiveProps =
    !announcer && announce
      ? {
          role,
          "aria-live": live,
          "aria-atomic": "true" as const,
        }
      : {};

  return (
    <div
      {...inlineLiveProps}
      className={cn(
        isResponsiveActions
          ? "flex flex-col gap-3 rounded-lg border px-3.5 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between"
          : "flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs",
        style.container,
        className
      )}
      {...props}
    >
      {isResponsiveActions ? (
        <>
          <div className="flex min-w-0 flex-1 items-start gap-3">
            {iconNode}
            {contentNode}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
        </>
      ) : (
        <>
          {iconNode}
          {contentNode}
        </>
      )}
    </div>
  );
}
