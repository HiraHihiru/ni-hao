import * as React from "react";
import { formatScopedLabel } from "@/lib/a11y";
import { cn } from "@/lib/utils";

interface ScrollableRegionScopeProps {
  /** Optional item title or context appended via formatScopedLabel when aria-label is provided. */
  contextLabel?: string | null;
  /** Optional stable item ID tiebreaker appended via formatScopedLabel when aria-label is provided. */
  itemId?: string | number | null;
}

type AccessibleRegionName =
  | { "aria-label": string; "aria-labelledby"?: string }
  | { "aria-label"?: string; "aria-labelledby": string };

type ScrollableRegionDivProps = Omit<
  React.HTMLAttributes<HTMLDivElement>,
  "role" | "tabIndex" | "aria-label" | "aria-labelledby"
> & {
  as?: "div";
} & ScrollableRegionScopeProps &
  AccessibleRegionName;

type ScrollableRegionPreProps = Omit<
  React.HTMLAttributes<HTMLPreElement>,
  "role" | "tabIndex" | "aria-label" | "aria-labelledby"
> & {
  as: "pre";
} & ScrollableRegionScopeProps &
  AccessibleRegionName;

export type ScrollableRegionProps = ScrollableRegionDivProps | ScrollableRegionPreProps;

const SCROLLABLE_REGION_FOCUS_CLASS =
  "focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas";

function resolveRegionAriaLabel(
  ariaLabel: string | undefined,
  contextLabel: string | null | undefined,
  itemId: string | number | null | undefined
): string | undefined {
  if (!ariaLabel) {
    return undefined;
  }
  const hasContext = Boolean(contextLabel && contextLabel.trim().length > 0);
  const hasId = itemId !== undefined && itemId !== null && String(itemId).trim().length > 0;
  if (!hasContext && !hasId) {
    return ariaLabel;
  }
  return formatScopedLabel(ariaLabel, contextLabel, { itemId });
}

export const ScrollableRegion = React.forwardRef<HTMLElement, ScrollableRegionProps>(
  function ScrollableRegion(props, ref) {
    if (props.as === "pre") {
      const { as, className, contextLabel, itemId, "aria-label": ariaLabel, ...rest } = props;
      void as;
      return (
        <pre
          ref={ref as React.Ref<HTMLPreElement>}
          role="region"
          tabIndex={0}
          aria-label={resolveRegionAriaLabel(ariaLabel, contextLabel, itemId)}
          className={cn(SCROLLABLE_REGION_FOCUS_CLASS, className)}
          {...rest}
        />
      );
    }

    const { as, className, contextLabel, itemId, "aria-label": ariaLabel, ...rest } = props;
    void as;
    return (
      <div
        ref={ref as React.Ref<HTMLDivElement>}
        role="region"
        tabIndex={0}
        aria-label={resolveRegionAriaLabel(ariaLabel, contextLabel, itemId)}
        className={cn(SCROLLABLE_REGION_FOCUS_CLASS, className)}
        {...rest}
      />
    );
  }
);
ScrollableRegion.displayName = "ScrollableRegion";
