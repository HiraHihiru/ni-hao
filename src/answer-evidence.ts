import type { Evidence } from './domain.ts';

export function hasValidAnswerEvidence(text: string, ids: readonly string[], evidence: readonly Evidence[]): boolean {
  return hasValidReferences(text, ids, evidence.map(item => item.id));
}

export function hasValidReferences(text: string, ids: readonly string[], availableIds: readonly string[]): boolean {
  const available = new Set(availableIds);
  return ids.length > 0 && ids.every(id => available.has(id)) && !/https?:\/\/|file:\/\/|[A-Za-z]:[\\/]|\\\\/.test(text);
}
