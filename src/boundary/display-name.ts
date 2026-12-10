import { hasPrivateCredential, hasPublicSearchSensitiveNumber } from './dlp.ts';

const MAX_DISPLAY_NAME_CHARS = 24;

export function sanitizeGroupDisplayName(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .normalize('NFKC')
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069<>`[\]{}|\\]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return undefined;
  if (
    hasPrivateCredential(cleaned)
    || hasPublicSearchSensitiveNumber(cleaned)
    || /https?:\/\/|file:\/\//iu.test(cleaned)
    || /^\d{5,}$/u.test(cleaned)
  ) {
    return undefined;
  }
  const truncated = [...cleaned].slice(0, MAX_DISPLAY_NAME_CHARS).join('').trim();
  return truncated || undefined;
}

export function extractSenderDisplayName(sender: unknown): string | undefined {
  if (typeof sender !== 'object' || sender === null || Array.isArray(sender)) return undefined;
  const record = sender as Record<string, unknown>;
  const card = typeof record.card === 'string' ? sanitizeGroupDisplayName(record.card) : undefined;
  if (card) return card;
  return typeof record.nickname === 'string' ? sanitizeGroupDisplayName(record.nickname) : undefined;
}
