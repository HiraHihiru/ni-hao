import * as React from "react";
import { cn } from "@/lib/utils";

const INTERACTIVE_DESCENDANT_SELECTOR =
  'button, a, input, select, textarea, [role="button"], [role="link"], label';

function isInteractiveDescendant(target: EventTarget | null, boundary: EventTarget | null): boolean {
  const element =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
  if (!element) return false;
  const interactive = element.closest(INTERACTIVE_DESCENDANT_SELECTOR);
  if (!interactive) return false;
  if (boundary instanceof Node && !boundary.contains(interactive)) return false;
  return interactive !== boundary;
}

function hasActiveTextSelection(): boolean {
  if (typeof window === "undefined") return false;
  const selection = window.getSelection();
  return Boolean(selection && selection.toString().length > 0);
}

export const DataTable = React.forwardRef<
  HTMLTableElement,
  React.TableHTMLAttributes<HTMLTableElement>
>(({ className, ...props }, ref) => (
  <table
    ref={ref}
    className={cn("w-full border-collapse text-left", className)}
    {...props}
  />
));
DataTable.displayName = "DataTable";

export interface DataTableCaptionProps extends React.HTMLAttributes<HTMLTableCaptionElement> {
  srOnly?: boolean;
}

export const DataTableCaption = React.forwardRef<HTMLTableCaptionElement, DataTableCaptionProps>(
  ({ className, srOnly = false, ...props }, ref) => (
    <caption
      ref={ref}
      className={cn(srOnly ? "sr-only" : "mb-2 text-left text-xs text-muted", className)}
      {...props}
    />
  )
);
DataTableCaption.displayName = "DataTableCaption";

export const DataTableHeader = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <thead ref={ref} className={cn(className)} {...props} />
));
DataTableHeader.displayName = "DataTableHeader";

export const DataTableBody = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <tbody ref={ref} className={cn(className)} {...props} />
));
DataTableBody.displayName = "DataTableBody";

export interface DataTableRowProps extends React.HTMLAttributes<HTMLTableRowElement> {
  /**
   * Optional pointer-convenience handler delegated to non-interactive areas of the row.
   * Keyboard activation must still be provided via a primary `DataTableRowTrigger` inside a cell.
   */
  onRowClick?: (event: React.MouseEvent<HTMLTableRowElement>) => void;
}

export const DataTableRow = React.forwardRef<HTMLTableRowElement, DataTableRowProps>(
  ({ className, onRowClick, onClick, ...props }, ref) => {
    const handleClick = (event: React.MouseEvent<HTMLTableRowElement>) => {
      onClick?.(event);
      if (!onRowClick || event.defaultPrevented) return;
      if (isInteractiveDescendant(event.target, event.currentTarget)) return;
      if (hasActiveTextSelection()) return;
      onRowClick(event);
    };

    return (
      <tr
        ref={ref}
        onClick={onRowClick || onClick ? handleClick : undefined}
        className={cn(onRowClick && "cursor-pointer", className)}
        {...props}
      />
    );
  }
);
DataTableRow.displayName = "DataTableRow";

export const DataTableHead = React.forwardRef<
  HTMLTableCellElement,
  React.ThHTMLAttributes<HTMLTableCellElement>
>(({ className, scope = "col", ...props }, ref) => (
  <th ref={ref} scope={scope} className={cn(className)} {...props} />
));
DataTableHead.displayName = "DataTableHead";

export const DataTableCell = React.forwardRef<
  HTMLTableCellElement,
  React.TdHTMLAttributes<HTMLTableCellElement>
>(({ className, ...props }, ref) => (
  <td ref={ref} className={cn(className)} {...props} />
));
DataTableCell.displayName = "DataTableCell";

export const DataTableRowTrigger = React.forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement>
>(({ className, type = "button", ...props }, ref) => (
  <button
    ref={ref}
    type={type}
    className={cn(
      "block w-full cursor-pointer rounded-md text-left transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas disabled:pointer-events-none disabled:opacity-50",
      className
    )}
    {...props}
  />
));
DataTableRowTrigger.displayName = "DataTableRowTrigger";
