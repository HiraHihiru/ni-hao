import * as React from "react";
import { useFormField } from "@/components/ui/form-field";
import { cn } from "@/lib/utils";

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(
  (
    {
      className,
      id,
      "aria-describedby": ariaDescribedBy,
      "aria-invalid": ariaInvalid,
      "aria-required": ariaRequired,
      ...props
    },
    ref
  ) => {
    const field = useFormField();
    const mergedDescribedBy =
      [field?.["aria-describedby"], ariaDescribedBy].filter(Boolean).join(" ") || undefined;

    return (
      <textarea
        ref={ref}
        id={id ?? field?.id}
        aria-describedby={mergedDescribedBy}
        aria-invalid={ariaInvalid ?? field?.["aria-invalid"]}
        aria-required={ariaRequired ?? field?.["aria-required"]}
        className={cn(
          "flex min-h-[90px] w-full rounded-lg border border-control-border bg-surface px-3 py-2 text-[13px] leading-relaxed text-primary shadow-xs placeholder:text-muted focus-visible:outline-hidden focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas aria-[invalid=true]:border-danger-dot aria-[invalid=true]:focus-visible:border-danger-dot disabled:cursor-not-allowed disabled:bg-subtle disabled:opacity-60",
          className
        )}
        {...props}
      />
    );
  }
);
Textarea.displayName = "Textarea";
