import * as React from "react";
import { AlertCircle } from "lucide-react";
import { cn } from "@/lib/utils";

export interface FormFieldContextValue {
  id: string;
  labelId: string;
  descriptionId?: string;
  errorId?: string;
  invalid: boolean;
  required: boolean;
  "aria-describedby"?: string;
  "aria-invalid"?: true;
  "aria-required"?: true;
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
  required?: boolean;
  announceError?: boolean;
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
  required = false,
  announceError = true,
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
      required,
      "aria-describedby": describedBy,
      "aria-invalid": hasError ? true : undefined,
      "aria-required": required ? true : undefined,
      "aria-labelledby": labelId,
    }),
    [id, labelId, descriptionId, errorId, hasError, required, describedBy]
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
      {required ? (
        <span aria-hidden="true" className="ml-0.5 text-danger-text">
          *
        </span>
      ) : null}
    </Label>
  );

  const errorElement = hasError ? (
    <p
      id={errorId}
      role={announceError ? "alert" : undefined}
      className={cn(
        "flex items-start gap-1 text-xs leading-snug text-danger-text",
        errorClassName
      )}
    >
      <AlertCircle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span>{error}</span>
    </p>
  ) : null;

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
              {errorElement}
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
        {errorElement}
      </div>
    </FormFieldContext.Provider>
  );
}
