import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-xs font-medium tracking-wide transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 disabled:pointer-events-none disabled:opacity-45 cursor-pointer",
  {
    variants: {
      variant: {
        default:
          "bg-cyan-500/15 text-cyan-200 border border-cyan-400/40 hover:bg-cyan-500/25 hover:border-cyan-300/70 shadow-[0_0_14px_rgba(34,211,238,0.12)]",
        emerald:
          "bg-emerald-500/15 text-emerald-200 border border-emerald-400/40 hover:bg-emerald-500/25 hover:border-emerald-300/70",
        amber:
          "bg-amber-500/15 text-amber-200 border border-amber-400/40 hover:bg-amber-500/25 hover:border-amber-300/70",
        destructive:
          "bg-rose-500/15 text-rose-200 border border-rose-500/45 hover:bg-rose-500/25 hover:border-rose-400/75",
        violet:
          "bg-violet-500/15 text-violet-200 border border-violet-400/40 hover:bg-violet-500/25 hover:border-violet-300/70",
        outline:
          "border border-cyan-400/25 bg-[#0d111a] text-slate-200 hover:bg-[#131926] hover:border-cyan-400/50",
        ghost:
          "text-slate-300 hover:bg-cyan-500/10 hover:text-cyan-200 border border-transparent",
      },
      size: {
        default: "h-9 px-3.5 py-2",
        sm: "h-7 px-2.5 text-[11px]",
        lg: "h-10 px-5 text-sm",
        icon: "h-9 w-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, ...props }, ref) => (
    <button
      ref={ref}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  )
);
Button.displayName = "Button";

export { buttonVariants };
