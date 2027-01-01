import * as React from "react";

export type FieldErrors<K extends string = string> = Partial<Record<K, string>>;

export interface SetValidationErrorsOptions<K extends string = string> {
  summary?: string | null;
  focusKey?: K;
  deferFocus?: boolean;
}

export function focusFieldById(elementId: string, defer = false): void {
  if (typeof document === "undefined" || !elementId) return;

  const tryFocus = () => {
    const el = document.getElementById(elementId);
    if (!el) return false;
    if (el instanceof HTMLElement && !el.hasAttribute("disabled")) {
      el.focus();
      if (typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "nearest" });
      }
      return true;
    }
    return false;
  };

  if (!defer && tryFocus()) {
    return;
  }

  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(() => {
      tryFocus();
    });
  }
}

export function useFormValidation<K extends string = string>(
  fieldIds?: Partial<Record<K, string>>
) {
  const [errors, setErrors] = React.useState<FieldErrors<K>>({});
  const [summary, setSummary] = React.useState<string | null>(null);
  const fieldIdsRef = React.useRef(fieldIds);
  fieldIdsRef.current = fieldIds;

  const getFieldId = React.useCallback((key: K): string => {
    return fieldIdsRef.current?.[key] ?? key;
  }, []);

  const setValidationErrors = React.useCallback(
    (nextErrors: FieldErrors<K>, options?: SetValidationErrorsOptions<K>) => {
      const cleaned: FieldErrors<K> = {};
      for (const [key, value] of Object.entries(nextErrors) as Array<[K, string | undefined]>) {
        if (typeof value === "string" && value.trim().length > 0) {
          cleaned[key] = value;
        }
      }

      setErrors(cleaned);
      setSummary(options?.summary ?? null);

      const orderedKeys = fieldIdsRef.current
        ? (Object.keys(fieldIdsRef.current) as K[]).filter((k) => Boolean(cleaned[k]))
        : [];
      const fallbackKeys = Object.keys(cleaned) as K[];
      const targetKey = options?.focusKey ?? orderedKeys[0] ?? fallbackKeys[0];

      if (targetKey) {
        const elementId = fieldIdsRef.current?.[targetKey] ?? targetKey;
        focusFieldById(elementId, Boolean(options?.deferFocus));
      }
    },
    []
  );

  const clearFieldError = React.useCallback((key: K) => {
    setErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      if (Object.keys(next).length === 0) {
        setSummary(null);
      }
      return next;
    });
  }, []);

  const clearAllErrors = React.useCallback(() => {
    setErrors((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setSummary(null);
  }, []);

  const errorCount = React.useMemo(() => Object.keys(errors).length, [errors]);
  const showSummary = errorCount >= 2 || Boolean(summary);
  const announceFieldError = !showSummary;

  return {
    errors,
    summary,
    errorCount,
    hasErrors: errorCount > 0 || Boolean(summary),
    showSummary,
    announceFieldError,
    getFieldId,
    setValidationErrors,
    clearFieldError,
    clearAllErrors,
  };
}
