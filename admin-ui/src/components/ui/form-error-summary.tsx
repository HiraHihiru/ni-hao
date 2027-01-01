import * as React from "react";
import { AlertCircle } from "lucide-react";
import { cn } from "@/lib/utils";

export interface FormErrorSummaryProps extends React.HTMLAttributes<HTMLDivElement> {
  errorCount: number;
  message?: string | null;
}

export function FormErrorSummary({
  errorCount,
  message,
  className,
  ...props
}: FormErrorSummaryProps) {
  if (errorCount < 2 && !message) {
    return null;
  }

  const summaryText = message || `请修正 ${errorCount} 处表单错误后再提交`;

  return (
    <div
      role="alert"
      aria-atomic="true"
      className={cn(
        "flex items-center gap-2 rounded-lg border border-danger-border bg-danger-bg px-3.5 py-2 text-xs font-medium text-danger-text",
        className
      )}
      {...props}
    >
      <AlertCircle aria-hidden="true" className="h-4 w-4 shrink-0" />
      <span>{summaryText}</span>
    </div>
  );
}
