import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

import {
  OverlayFocusProvider,
  useOverlayContentFocus,
  useOverlayTriggerRegistration,
  type OverlayFocusTarget,
} from "@/components/ui/overlay-focus";

export interface SheetProps extends React.ComponentPropsWithoutRef<typeof DialogPrimitive.Root> {
  returnFocusTo?: OverlayFocusTarget;
}

export function Sheet({ returnFocusTo, open, children, ...props }: SheetProps) {
  return (
    <OverlayFocusProvider open={open} returnFocusTo={returnFocusTo}>
      <DialogPrimitive.Root open={open} {...props}>
        {children}
      </DialogPrimitive.Root>
    </OverlayFocusProvider>
  );
}

export const SheetTrigger = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Trigger>
>(function SheetTrigger(props, ref) {
  useOverlayTriggerRegistration();
  return <DialogPrimitive.Trigger ref={ref} {...props} />;
});
SheetTrigger.displayName = "SheetTrigger";

export const SheetClose = DialogPrimitive.Close;

export function SheetContent({
  className,
  children,
  onCloseAutoFocus,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>) {
  const { contentRef, handleCloseAutoFocus } = useOverlayContentFocus(onCloseAutoFocus);
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-overlay backdrop-blur-xs" />
      <DialogPrimitive.Content
        ref={contentRef}
        onCloseAutoFocus={handleCloseAutoFocus}
        className={cn(
          "fixed inset-y-0 right-0 z-50 flex w-full max-w-2xl flex-col border-l border-default bg-surface p-5 text-primary shadow-[var(--shadow-popover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
          className
        )}
        {...props}
      >
        <DialogPrimitive.Close
          aria-label="关闭面板"
          className="absolute right-4 top-4 rounded-md p-1.5 text-muted hover:bg-hover hover:text-primary cursor-pointer"
        >
          <X className="h-4 w-4" />
        </DialogPrimitive.Close>
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function SheetHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("mb-3 flex flex-col gap-1 pr-8", className)} {...props} />;
}

export function SheetTitle({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      className={cn("text-base font-semibold text-primary", className)}
      {...props}
    />
  );
}

export function SheetDescription({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      className={cn("text-[13px] leading-relaxed text-secondary", className)}
      {...props}
    />
  );
}
