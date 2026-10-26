import type { Evidence } from './domain.ts';

export function hasValidAnswerEvidence(text: string, ids: readonly string[], evidence: readonly Evidence[]): boolean {
  const available = new Set(evidence.map(item => item.id));
  return ids.length > 0 && ids.every(id => available.has(id)) && !/https?:\/\/|file:\/\/|[A-Za-z]:[\\/]|\\\\/.test(text);
}
