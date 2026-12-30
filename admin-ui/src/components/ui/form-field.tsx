import * as React from "react";
import { cn } from "@/lib/utils";

export interface FormFieldContextValue {
  id: string;
  labelId: string;
  descriptionId?: string;
  errorId?: string;
  invalid: boolean;
  "aria-describedby"?: string;
  "aria-invalid"?: true;
  "aria-labelledby": string;
}

const FormFieldContext = React.createContext<FormFieldContextValue | null>(null);

export function useFormField(): FormFieldContextValue | null {
  return React.useContext(FormFieldContext);
}

export const Label = React.forwardRef<
  HTMLLabelElement,
  React.LabelHTMLAttributes<HTMLLabelElement>
>(({ className, ...props }, ref) => (
  <label
    ref={ref}
    className={cn("block text-xs font-medium text-secondary", className)}
    {...props}
  />
));
Label.displayName = "Label";

export interface FormFieldProps {
  label: React.ReactNode;
  labelSuffix?: React.ReactNode;
  description?: React.ReactNode;
  error?: React.ReactNode;
  hideLabel?: boolean;
  orientation?: "vertical" | "horizontal";
  id?: string;
  className?: string;
  labelClassName?: string;
  descriptionClassName?: string;
  errorClassName?: string;
  children: React.ReactNode | ((field: FormFieldContextValue) => React.ReactNode);
}

export function FormField({
  label,
  labelSuffix,
  description,
  error,
  hideLabel = false,
  orientation = "vertical",
  id: explicitId,
  className,
  labelClassName,
  descriptionClassName,
  errorClassName,
  children,
}: FormFieldProps) {
  const generatedId = React.useId();
  const id = explicitId ?? generatedId;
  const labelId = `${id}-label`;
  const hasDescription = description !== undefined && description !== null && description !== false;
  const hasError = error !== undefined && error !== null && error !== false && error !== "";
  const descriptionId = hasDescription ? `${id}-description` : undefined;
  const errorId = hasError ? `${id}-error` : undefined;

  const describedBy = [descriptionId, errorId].filter(Boolean).join(" ") || undefined;

  const contextValue = React.useMemo<FormFieldContextValue>(
    () => ({
      id,
      labelId,
      descriptionId,
      errorId,
      invalid: hasError,
      "aria-describedby": describedBy,
      "aria-invalid": hasError ? true : undefined,
      "aria-labelledby": labelId,
    }),
    [id, labelId, descriptionId, errorId, hasError, describedBy]
  );

  const renderedChildren =
    typeof children === "function" ? children(contextValue) : children;

  const labelElement = (
    <Label
      id={labelId}
      htmlFor={id}
      className={cn(hideLabel && "sr-only", labelClassName)}
    >
      {label}
    </Label>
  );

  if (orientation === "horizontal") {
    return (
      <FormFieldContext.Provider value={contextValue}>
        <div
          className={cn(
            "flex min-w-0 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3",
            className
          )}
        >
          {labelElement}
          {hasDescription || hasError ? (
            <div className="min-w-0 flex-1 space-y-1">
              {renderedChildren}
              {hasDescription ? (
                <p
                  id={descriptionId}
                  className={cn("text-[11px] text-muted", descriptionClassName)}
                >
                  {description}
                </p>
              ) : null}
              {hasError ? (
                <p
                  id={errorId}
                  role="alert"
                  className={cn("text-xs text-danger-text", errorClassName)}
                >
                  {error}
                </p>
              ) : null}
            </div>
          ) : (
            renderedChildren
          )}
        </div>
      </FormFieldContext.Provider>
    );
  }

  return (
    <FormFieldContext.Provider value={contextValue}>
      <div className={cn(hideLabel ? "space-y-0" : "space-y-1.5", className)}>
        {labelSuffix && !hideLabel ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {labelElement}
            {labelSuffix}
          </div>
        ) : (
          labelElement
        )}
        {renderedChildren}
        {hasDescription ? (
          <p
            id={descriptionId}
            className={cn("text-[11px] text-muted", descriptionClassName)}
          >
            {description}
          </p>
        ) : null}
        {hasError ? (
          <p
            id={errorId}
            role="alert"
            className={cn("text-xs text-danger-text", errorClassName)}
          >
            {error}
          </p>
        ) : null}
      </div>
    </FormFieldContext.Provider>
  );
}
