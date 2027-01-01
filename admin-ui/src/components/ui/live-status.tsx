import * as React from "react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

export type LiveStatusPoliteness = "polite" | "assertive";
export type LiveStatusVariant = "centered" | "compact" | "banner" | "sr-only";

export interface LiveStatusProps extends React.HTMLAttributes<HTMLDivElement> {
  /**
   * Status message to announce. Keep this component mounted in the DOM and pass
   * `null` / `undefined` / `""` when idle so assistive technologies (VoiceOver,
   * NVDA) reliably detect subsequent status updates (WCAG 2.2 SC 4.1.3 / ARIA22).
   */
  message?: React.ReactNode;
  politeness?: LiveStatusPoliteness;
  variant?: LiveStatusVariant;
  loading?: boolean;
}

const VARIANT_STYLES: Record<LiveStatusVariant, string> = {
  centered: "flex items-center justify-center gap-2 py-10 text-center text-xs text-muted",
  compact:
    "flex items-center gap-2 rounded-lg border border-default bg-subtle/50 px-3 py-2 text-xs text-secondary",
  banner:
    "flex items-start gap-2.5 rounded-lg border border-default bg-surface px-3.5 py-2.5 text-xs text-secondary",
  "sr-only": "sr-only",
};

function hasRenderableContent(value: React.ReactNode): boolean {
  if (value === null || value === undefined || typeof value === "boolean") {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return true;
}

export function LiveStatus({
  message,
  children,
  politeness = "polite",
  variant = "compact",
  loading = false,
  className,
  ...props
}: LiveStatusProps) {
  const content = message !== undefined ? message : children;
  const active = hasRenderableContent(content);
  const role = politeness === "assertive" ? "alert" : "status";

  return (
    <div
      role={role}
      aria-live={politeness}
      aria-atomic="true"
      className={active ? cn(VARIANT_STYLES[variant], className) : "sr-only"}
      {...props}
    >
      {active ? (
        <>
          {loading && variant !== "sr-only" ? (
            <Loader2
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 animate-spin text-accent-fg"
            />
          ) : null}
          <span>{content}</span>
        </>
      ) : null}
    </div>
  );
}
