import * as React from "react";
import { cn } from "@/lib/utils";

export interface FileDropzoneProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "onChange" | "children"> {
  onFileSelect: (file: File | null) => void;
  children?: React.ReactNode;
  labelClassName?: string;
  dragOverClassName?: string;
}

export const FileDropzone = React.forwardRef<HTMLInputElement, FileDropzoneProps>(
  (
    {
      onFileSelect,
      children,
      className,
      labelClassName,
      dragOverClassName,
      disabled,
      ...inputProps
    },
    ref
  ) => {
    const [dragOver, setDragOver] = React.useState(false);

    const handleDragOver = (event: React.DragEvent<HTMLLabelElement>) => {
      if (disabled) return;
      event.preventDefault();
      setDragOver(true);
    };

    const handleDragLeave = (event: React.DragEvent<HTMLLabelElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        setDragOver(false);
      }
    };

    const handleDrop = (event: React.DragEvent<HTMLLabelElement>) => {
      event.preventDefault();
      setDragOver(false);
      if (disabled) return;
      const file = event.dataTransfer.files?.[0];
      if (file) {
        onFileSelect(file);
      }
    };

    const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0] ?? null;
      onFileSelect(file);
      event.currentTarget.value = "";
    };

    return (
      <label
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={cn(
          "relative flex cursor-pointer flex-col items-center justify-center gap-2.5 rounded-xl border-2 border-dashed p-8 text-center transition-colors focus-within:ring-2 focus-within:ring-focus-ring focus-within:ring-offset-2 focus-within:ring-offset-canvas",
          dragOver
            ? (dragOverClassName ?? "border-accent bg-accent-soft")
            : "border-control-border bg-subtle/50 hover:border-accent",
          disabled && "pointer-events-none cursor-not-allowed opacity-50",
          labelClassName ?? className
        )}
      >
        {children}
        <input
          ref={ref}
          type="file"
          disabled={disabled}
          className="sr-only"
          onChange={handleChange}
          {...inputProps}
        />
      </label>
    );
  }
);
FileDropzone.displayName = "FileDropzone";
