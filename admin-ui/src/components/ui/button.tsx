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

type ButtonVariantProps = VariantProps<typeof buttonVariants>;

export interface ButtonAsButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    ButtonVariantProps {
  href?: undefined;
}

export interface ButtonLinkProps
  extends React.AnchorHTMLAttributes<HTMLAnchorElement>,
    ButtonVariantProps {
  href: string;
  /** 是否默认在新标签页打开，默认为 true */
  external?: boolean;
}

export type ButtonProps = ButtonAsButtonProps | ButtonLinkProps;

function mergeExternalRel(rel?: string): string {
  const tokens = new Set((rel ?? "").split(/\s+/).filter(Boolean));
  tokens.add("noopener");
  tokens.add("noreferrer");
  return Array.from(tokens).join(" ");
}

export const ButtonLink = React.forwardRef<HTMLAnchorElement, ButtonLinkProps>(
  ({ className, variant, size, external = true, target, rel, children, ...props }, ref) => {
    const resolvedTarget = target ?? (external ? "_blank" : undefined);
    const opensNewTab = resolvedTarget === "_blank";
    const resolvedRel = opensNewTab ? mergeExternalRel(rel) : rel;

    return (
      <a
        ref={ref}
        target={resolvedTarget}
        rel={resolvedRel}
        className={cn(buttonVariants({ variant, size }), className)}
        {...props}
      >
        {children}
        {opensNewTab ? <span className="sr-only">（在新标签页打开）</span> : null}
      </a>
    );
  }
);
ButtonLink.displayName = "ButtonLink";

export const Button = React.forwardRef<HTMLButtonElement | HTMLAnchorElement, ButtonProps>(
  (props, ref) => {
    if (typeof props.href === "string") {
      return <ButtonLink ref={ref as React.ForwardedRef<HTMLAnchorElement>} {...props} />;
    }

    const { className, variant, size, href: _href, ...buttonProps } = props;
    return (
      <button
        ref={ref as React.ForwardedRef<HTMLButtonElement>}
        className={cn(buttonVariants({ variant, size }), className)}
        {...buttonProps}
      />
    );
  }
);
Button.displayName = "Button";

export { buttonVariants };
