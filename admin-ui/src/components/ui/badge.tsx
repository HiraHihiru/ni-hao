import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-mono font-semibold uppercase tracking-wider border",
  {
    variants: {
      variant: {
        cyan: "border-cyan-400/35 bg-cyan-500/10 text-cyan-300",
        emerald: "border-emerald-400/35 bg-emerald-500/10 text-emerald-300",
        amber: "border-amber-400/35 bg-amber-500/10 text-amber-300",
        crimson: "border-rose-500/40 bg-rose-500/10 text-rose-300",
        violet: "border-violet-400/35 bg-violet-500/10 text-violet-300",
        neutral: "border-slate-600/50 bg-slate-800/60 text-slate-300",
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
