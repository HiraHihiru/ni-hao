import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg text-[13px] font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas disabled:pointer-events-none disabled:opacity-50 cursor-pointer",
  {
    variants: {
      variant: {
        default: "bg-accent text-white shadow-xs hover:bg-accent-hover",
        emerald:
          "border border-success-border bg-success-bg text-success-text hover:border-success-dot/60",
        amber: "border border-warn-border bg-warn-bg text-warn-text hover:border-warn-dot/60",
        destructive:
          "border border-danger-border bg-danger-bg text-danger-text hover:border-danger-dot/60",
        violet:
          "border border-violet-border bg-violet-bg text-violet-text hover:border-violet-dot/60",
        outline: "border border-control-border bg-surface text-primary shadow-xs hover:bg-subtle",
        ghost: "border border-transparent text-secondary hover:bg-hover hover:text-primary",
      },
      size: {
        default: "h-9 px-3.5 py-2",
        sm: "h-8 px-3 text-xs",
        xs: "min-h-6 min-w-6 px-2 py-0.5 text-xs",
        lg: "h-10 px-5 text-sm",
        icon: "h-9 w-9",
        "icon-sm": "h-7 w-7 p-0",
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
