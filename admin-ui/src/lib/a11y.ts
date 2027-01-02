export interface ScopedLabelOptions {
  /** Optional stable item identifier appended as a tiebreaker so duplicate titles stay unique. */
  itemId?: string | number | null;
  /** Maximum character length for the item context title before truncation (default: 40). */
  maxContextLength?: number;
}

const DEFAULT_MAX_CONTEXT_LENGTH = 40;

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateContext(value: string, maxLength: number): string {
  if (maxLength <= 0 || value.length <= maxLength) {
    return value;
  }
  if (maxLength === 1) {
    return "…";
  }
  return `${value.slice(0, maxLength - 1).trimEnd()}…`;
}

/**
 * Formats an item-scoped accessible name with the visible label placed first
 * (WCAG 2.2 SC 2.5.3 Label in Name, SC 2.4.6 Headings and Labels, SC 1.3.1 Info and Relationships).
 */
export function formatScopedLabel(
  visibleLabel: string,
  contextTitle?: string | null,
  options?: ScopedLabelOptions
): string {
  const baseLabel = normalizeWhitespace(visibleLabel);
  const maxContextLength = options?.maxContextLength ?? DEFAULT_MAX_CONTEXT_LENGTH;
  const rawContext = contextTitle ? normalizeWhitespace(contextTitle) : "";
  const rawId =
    options?.itemId !== undefined && options?.itemId !== null
      ? normalizeWhitespace(String(options.itemId))
      : "";

  const truncatedContext = rawContext ? truncateContext(rawContext, maxContextLength) : "";
  const hasDistinctId = Boolean(rawId && rawId !== rawContext && rawId !== truncatedContext);

  const scope =
    truncatedContext && hasDistinctId
      ? `${truncatedContext} (#${rawId})`
      : truncatedContext || (rawId ? `#${rawId}` : "");

  if (!scope) {
    return baseLabel;
  }
  return `${baseLabel}：${scope}`;
}
