import * as React from "react";
import { cn } from "@/lib/utils";

export interface CheckboxFieldProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "type"> {
  children: React.ReactNode;
  inputClassName?: string;
}

export const CheckboxField = React.forwardRef<HTMLInputElement, CheckboxFieldProps>(
  ({ children, className, inputClassName, disabled, ...props }, ref) => {
    return (
      <label
        className={cn(
          "flex min-h-6 cursor-pointer items-center gap-2 py-1 text-xs text-primary",
          disabled && "cursor-not-allowed opacity-60",
          className
        )}
      >
        <input
          ref={ref}
          type="checkbox"
          disabled={disabled}
          className={cn(
            "h-4 w-4 shrink-0 rounded border-default accent-accent focus-ring disabled:cursor-not-allowed",
            inputClassName
          )}
          {...props}
        />
        <span>{children}</span>
      </label>
    );
  }
);
CheckboxField.displayName = "CheckboxField";
