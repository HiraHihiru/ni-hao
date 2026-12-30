import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";

const toggleButtonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap border font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer",
  {
    variants: {
      variant: {
        pill: "rounded-full",
        button: "rounded-lg shadow-xs",
        segment: "rounded-md",
      },
      size: {
        xs: "min-h-6 px-2 py-0.5 text-[11px]",
        sm: "px-3 py-1 text-xs",
        default: "h-8 px-3 text-xs",
      },
      pressed: {
        true: "",
        false: "",
      },
    },
    compoundVariants: [
      {
        variant: "pill",
        pressed: true,
        className:
          "border-accent bg-accent-soft text-accent-fg font-semibold shadow-xs forced-colors:border-[Highlight]",
      },
      {
        variant: "pill",
        pressed: false,
        className:
          "border-default bg-subtle text-secondary hover:bg-hover hover:text-primary",
      },
      {
        variant: "button",
        pressed: true,
        className:
          "border-accent bg-accent text-white font-semibold hover:bg-accent-hover forced-colors:border-[Highlight]",
      },
      {
        variant: "button",
        pressed: false,
        className:
          "border-default bg-surface text-primary hover:bg-subtle",
      },
      {
        variant: "segment",
        pressed: true,
        className:
          "border-strong bg-surface text-primary font-semibold shadow-xs forced-colors:border-[Highlight]",
      },
      {
        variant: "segment",
        pressed: false,
        className:
          "border-transparent text-secondary hover:text-primary",
      },
    ],
    defaultVariants: {
      variant: "pill",
      size: "sm",
      pressed: false,
    },
  }
);

export interface ToggleButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "aria-pressed">,
    Omit<VariantProps<typeof toggleButtonVariants>, "pressed"> {
  pressed: boolean;
  showCheckIcon?: boolean;
}

export const ToggleButton = React.forwardRef<HTMLButtonElement, ToggleButtonProps>(
  (
    {
      className,
      variant = "pill",
      size = "sm",
      pressed,
      showCheckIcon = true,
      type = "button",
      children,
      ...props
    },
    ref
  ) => (
    <button
      ref={ref}
      type={type}
      aria-pressed={pressed}
      data-state={pressed ? "on" : "off"}
      className={cn(toggleButtonVariants({ variant, size, pressed }), className)}
      {...props}
    >
      {pressed && showCheckIcon ? (
        <Check aria-hidden="true" className="h-3 w-3 shrink-0" />
      ) : null}
      {children}
    </button>
  )
);
ToggleButton.displayName = "ToggleButton";

export interface SegmentedControlOption<T extends string = string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string = string> {
  "aria-label": string;
  value: T;
  onValueChange: (value: T) => void;
  options: ReadonlyArray<SegmentedControlOption<T>>;
  surface?: "subtle" | "card";
  className?: string;
  itemClassName?: string;
}

export function SegmentedControl<T extends string = string>({
  "aria-label": ariaLabel,
  value,
  onValueChange,
  options,
  surface = "subtle",
  className,
  itemClassName,
}: SegmentedControlProps<T>) {
  const isCard = surface === "card";
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn(
        isCard
          ? "inline-grid gap-1.5 rounded-xl border border-default bg-surface p-1.5 shadow-[var(--shadow-card)]"
          : "inline-flex rounded-lg border border-default bg-subtle p-0.5 text-xs",
        className
      )}
    >
      {options.map((option) => {
        const isPressed = option.value === value;
        return (
          <ToggleButton
            key={option.value}
            variant="segment"
            size="sm"
            pressed={isPressed}
            disabled={option.disabled}
            onClick={() => onValueChange(option.value)}
            className={cn(
              isCard
                ? cn(
                    "gap-2 rounded-lg px-4 py-2",
                    isPressed
                      ? "border-accent bg-accent-soft text-accent-fg shadow-xs"
                      : "hover:bg-hover"
                  )
                : "px-2.5 py-1",
              itemClassName
            )}
          >
            {option.icon}
            <span>{option.label}</span>
          </ToggleButton>
        );
      })}
    </div>
  );
}

export { toggleButtonVariants };
