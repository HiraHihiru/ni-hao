import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium",
  {
    variants: {
      variant: {
        cyan: "border-info-border bg-info-bg text-info-text",
        emerald: "border-success-border bg-success-bg text-success-text",
        amber: "border-warn-border bg-warn-bg text-warn-text",
        crimson: "border-danger-border bg-danger-bg text-danger-text",
        violet: "border-violet-border bg-violet-bg text-violet-text",
        neutral: "border-default bg-subtle text-secondary",
      },
    },
    defaultVariants: {
      variant: "neutral",
    },
  }
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
