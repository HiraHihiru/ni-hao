import * as React from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown } from "lucide-react";
import { useFormField } from "@/components/ui/form-field";
import {
  createSelectInertController,
  type SelectInertController,
} from "@/components/ui/select-inert";
import { cn } from "@/lib/utils";

interface SelectInertContextValue {
  registerContent: (node: HTMLElement | null) => void;
  releaseInert: () => void;
}

const SelectInertContext = React.createContext<SelectInertContextValue | null>(null);

export function Select({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentPropsWithoutRef<typeof SelectPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(Boolean(defaultOpen));
  const isControlled = open !== undefined;
  const isOpen = isControlled ? open : uncontrolledOpen;

  const contentNodeRef = React.useRef<HTMLElement | null>(null);
  const controllerRef = React.useRef<SelectInertController | null>(null);

  const getController = React.useCallback(() => {
    if (!controllerRef.current) {
      controllerRef.current = createSelectInertController(
        () => contentNodeRef.current?.ownerDocument ?? (typeof document !== "undefined" ? document : null),
        () => contentNodeRef.current
      );
    }
    return controllerRef.current;
  }, []);

  const releaseInert = React.useCallback(() => {
    controllerRef.current?.stop();
  }, []);

  const registerContent = React.useCallback(
    (node: HTMLElement | null) => {
      contentNodeRef.current = node;
      if (node && isOpen) {
        getController().start();
      }
    },
    [getController, isOpen]
  );

  React.useLayoutEffect(() => {
    if (!isOpen) {
      controllerRef.current?.stop();
      return;
    }

    const controller = getController();
    controller.start();
    return () => {
      controller.stop();
    };
  }, [isOpen, getController]);

  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (!isControlled) {
        if (!nextOpen) {
          controllerRef.current?.stop();
        }
        setUncontrolledOpen(nextOpen);
      }
      onOpenChange?.(nextOpen);
    },
    [isControlled, onOpenChange]
  );

  const contextValue = React.useMemo<SelectInertContextValue>(
    () => ({ registerContent, releaseInert }),
    [registerContent, releaseInert]
  );

  return (
    <SelectInertContext.Provider value={contextValue}>
      <SelectPrimitive.Root
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={handleOpenChange}
        {...props}
      />
    </SelectInertContext.Provider>
  );
}

export const SelectValue = SelectPrimitive.Value;

export function SelectTrigger({
  className,
  children,
  id,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  "aria-required": ariaRequired,
  ...props
}: React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger>) {
  const field = useFormField();
  const mergedDescribedBy =
    [field?.["aria-describedby"], ariaDescribedBy].filter(Boolean).join(" ") || undefined;

  return (
    <SelectPrimitive.Trigger
      id={id ?? field?.id}
      aria-describedby={mergedDescribedBy}
      aria-invalid={ariaInvalid ?? field?.["aria-invalid"]}
      aria-required={ariaRequired ?? field?.["aria-required"]}
      className={cn(
        "inline-flex h-9 w-full items-center justify-between gap-2 rounded-lg border border-control-border bg-surface px-3 text-[13px] text-primary shadow-xs hover:bg-subtle focus-visible:outline-hidden focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas aria-[invalid=true]:border-danger-dot aria-[invalid=true]:focus-visible:border-danger-dot disabled:opacity-50 cursor-pointer",
        className
      )}
      {...props}
    >
      <span className="truncate">{children}</span>
      <SelectPrimitive.Icon asChild>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectContent({
  className,
  children,
  onCloseAutoFocus,
  ...props
}: React.ComponentPropsWithoutRef<typeof SelectPrimitive.Content>) {
  const inertContext = React.useContext(SelectInertContext);

  const handleContentRef = React.useCallback<React.RefCallback<HTMLDivElement>>(
    (node) => {
      inertContext?.registerContent(node);
    },
    [inertContext]
  );

  const handleCloseAutoFocus = React.useCallback(
    (event: Event) => {
      inertContext?.releaseInert();
      onCloseAutoFocus?.(event);
    },
    [inertContext, onCloseAutoFocus]
  );

  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        ref={handleContentRef}
        position="popper"
        sideOffset={4}
        onCloseAutoFocus={handleCloseAutoFocus}
        className={cn(
          "z-50 min-w-[var(--radix-select-trigger-width)] max-h-64 overflow-y-auto rounded-lg border border-default bg-surface p-1 text-primary shadow-[var(--shadow-popover)]",
          className
        )}
        {...props}
      >
        <SelectPrimitive.Viewport>{children}</SelectPrimitive.Viewport>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

export function SelectItem({
  className,
  children,
  ...props
}: React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      className={cn(
        "group relative flex w-full select-none items-center rounded-md px-2.5 py-1.5 pr-7 text-[13px] text-primary outline-hidden data-[highlighted]:bg-accent data-[highlighted]:text-white data-[highlighted]:ring-2 data-[highlighted]:ring-inset data-[highlighted]:ring-focus-ring data-[state=checked]:font-medium data-[disabled]:opacity-50 cursor-pointer",
        className
      )}
      {...props}
    >
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator className="absolute right-2 inline-flex items-center">
        <Check className="h-3.5 w-3.5 text-accent-fg group-data-[highlighted]:text-white" />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  );
}
