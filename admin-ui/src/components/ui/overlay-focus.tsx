import * as React from "react";

export type OverlayFocusTarget =
  | HTMLElement
  | null
  | undefined
  | React.RefObject<HTMLElement | null>
  | (() => HTMLElement | null | undefined);

interface OverlayFocusContextValue {
  getReturnFocusTarget: () => HTMLElement | null;
  getCapturedTrigger: () => HTMLElement | null;
  hasTrigger: () => boolean;
  registerTrigger: () => () => void;
  setContentElement: (el: HTMLElement | null) => void;
}

const OverlayFocusContext = React.createContext<OverlayFocusContextValue | null>(null);

function resolveFocusTarget(target: OverlayFocusTarget): HTMLElement | null {
  if (!target) return null;
  if (typeof target === "function") {
    const resolved = target();
    return resolved instanceof HTMLElement ? resolved : null;
  }
  if ("current" in target) {
    return target.current instanceof HTMLElement ? target.current : null;
  }
  return target instanceof HTMLElement ? target : null;
}

function getMainFallbackElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const main =
    document.getElementById("main-content") ?? document.querySelector<HTMLElement>("main");
  if (!main) return null;
  if (!main.hasAttribute("tabindex")) {
    main.setAttribute("tabindex", "-1");
  }
  return main;
}

export interface OverlayFocusProviderProps {
  open?: boolean;
  returnFocusTo?: OverlayFocusTarget;
  children: React.ReactNode;
}

export function OverlayFocusProvider({
  open,
  returnFocusTo,
  children,
}: OverlayFocusProviderProps) {
  const prevOpenRef = React.useRef<boolean>(false);
  const capturedTriggerRef = React.useRef<HTMLElement | null>(null);
  const contentElementRef = React.useRef<HTMLElement | null>(null);
  const triggerCountRef = React.useRef<number>(0);
  const returnFocusToRef = React.useRef<OverlayFocusTarget>(returnFocusTo);
  returnFocusToRef.current = returnFocusTo;

  // Capture document.activeElement synchronously during the false -> true transition,
  // before Radix's FocusScope child effects move focus inside the overlay.
  if (open && !prevOpenRef.current) {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement &&
      !contentElementRef.current?.contains(active)
    ) {
      capturedTriggerRef.current = active;
    } else {
      capturedTriggerRef.current = null;
    }
  }

  React.useEffect(() => {
    prevOpenRef.current = Boolean(open);
  }, [open]);

  const contextValue = React.useMemo<OverlayFocusContextValue>(
    () => ({
      getReturnFocusTarget: () => resolveFocusTarget(returnFocusToRef.current),
      getCapturedTrigger: () => capturedTriggerRef.current,
      hasTrigger: () => triggerCountRef.current > 0,
      registerTrigger: () => {
        triggerCountRef.current += 1;
        return () => {
          triggerCountRef.current = Math.max(0, triggerCountRef.current - 1);
        };
      },
      setContentElement: (el) => {
        contentElementRef.current = el;
      },
    }),
    []
  );

  return (
    <OverlayFocusContext.Provider value={contextValue}>
      {children}
    </OverlayFocusContext.Provider>
  );
}

export function useOverlayTriggerRegistration(): void {
  const ctx = React.useContext(OverlayFocusContext);
  React.useEffect(() => {
    if (!ctx) return;
    return ctx.registerTrigger();
  }, [ctx]);
}

export function useOverlayContentFocus(
  onCloseAutoFocus?: (event: Event) => void
): {
  contentRef: React.RefCallback<HTMLElement>;
  handleCloseAutoFocus: (event: Event) => void;
} {
  const ctx = React.useContext(OverlayFocusContext);

  const contentRef = React.useCallback<React.RefCallback<HTMLElement>>(
    (node) => {
      ctx?.setContentElement(node);
    },
    [ctx]
  );

  const handleCloseAutoFocus = React.useCallback(
    (event: Event) => {
      onCloseAutoFocus?.(event);
      if (event.defaultPrevented || !ctx) {
        return;
      }

      const explicitTarget = ctx.getReturnFocusTarget();
      if (ctx.hasTrigger() && !explicitTarget) {
        return;
      }

      const candidates: Array<HTMLElement | null> = [
        explicitTarget,
        ctx.getCapturedTrigger(),
        getMainFallbackElement(),
      ];

      for (const candidate of candidates) {
        if (
          !candidate ||
          !candidate.isConnected ||
          candidate === document.body ||
          candidate === document.documentElement
        ) {
          continue;
        }
        candidate.focus();
        if (document.activeElement === candidate) {
          event.preventDefault();
          return;
        }
      }
    },
    [ctx, onCloseAutoFocus]
  );

  return { contentRef, handleCloseAutoFocus };
}
