import * as React from "react";
import { cn } from "@/lib/utils";

type AccessibleRegionName =
  | { "aria-label": string; "aria-labelledby"?: string }
  | { "aria-label"?: string; "aria-labelledby": string };

type ScrollableRegionDivProps = Omit<
  React.HTMLAttributes<HTMLDivElement>,
  "role" | "tabIndex" | "aria-label" | "aria-labelledby"
> & {
  as?: "div";
} & AccessibleRegionName;

type ScrollableRegionPreProps = Omit<
  React.HTMLAttributes<HTMLPreElement>,
  "role" | "tabIndex" | "aria-label" | "aria-labelledby"
> & {
  as: "pre";
} & AccessibleRegionName;

export type ScrollableRegionProps = ScrollableRegionDivProps | ScrollableRegionPreProps;

const SCROLLABLE_REGION_FOCUS_CLASS =
  "focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas";

export const ScrollableRegion = React.forwardRef<HTMLElement, ScrollableRegionProps>(
  function ScrollableRegion(props, ref) {
    if (props.as === "pre") {
      const { as, className, ...rest } = props;
      void as;
      return (
        <pre
          ref={ref as React.Ref<HTMLPreElement>}
          role="region"
          tabIndex={0}
          className={cn(SCROLLABLE_REGION_FOCUS_CLASS, className)}
          {...rest}
        />
      );
    }

    const { as, className, ...rest } = props;
    void as;
    return (
      <div
        ref={ref as React.Ref<HTMLDivElement>}
        role="region"
        tabIndex={0}
        className={cn(SCROLLABLE_REGION_FOCUS_CLASS, className)}
        {...rest}
      />
    );
  }
);
ScrollableRegion.displayName = "ScrollableRegion";
