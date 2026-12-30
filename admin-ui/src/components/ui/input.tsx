import * as React from "react";
import { useFormField } from "@/components/ui/form-field";
import { cn } from "@/lib/utils";

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, type = "text", id, "aria-describedby": ariaDescribedBy, "aria-invalid": ariaInvalid, ...props }, ref) => {
    const field = useFormField();
    const mergedDescribedBy =
      [field?.["aria-describedby"], ariaDescribedBy].filter(Boolean).join(" ") || undefined;

    return (
      <input
        ref={ref}
        type={type}
        id={id ?? field?.id}
        aria-describedby={mergedDescribedBy}
        aria-invalid={ariaInvalid ?? field?.["aria-invalid"]}
        className={cn(
          "flex h-9 w-full rounded-lg border border-control-border bg-surface px-3 py-1.5 text-[13px] text-primary shadow-xs placeholder:text-muted focus-visible:outline-hidden focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas disabled:cursor-not-allowed disabled:bg-subtle disabled:opacity-60",
          className
        )}
        {...props}
      />
    );
  }
);
Input.displayName = "Input";
