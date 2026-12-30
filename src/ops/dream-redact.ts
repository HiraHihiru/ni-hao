import { extractEmails, extractSensitiveQuestionLiterals } from '../boundary/dlp.ts';
import type { StoredGroupMessage } from '../memory/group-messages.ts';
import type { KnowledgeGapRecord, KnowledgeGapSignal } from '../memory/knowledge-gaps.ts';

export class SpeakerAnonymizer {
  private aliases = new Map<string, string>();

  alias(senderId: string | null | undefined): string {
    const id = senderId?.trim();
    if (!id) return 'User_Unknown';
    const existing = this.aliases.get(id);
    if (existing) return existing;
    const index = this.aliases.size;
    const label = index < 26 ? `User_${String.fromCharCode(65 + index)}` : `User_${index + 1}`;
    this.aliases.set(id, label);
    return label;
  }
}

export function redactForDream(text: string): string {
  let out = text
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s"'`<>|]+/gu, '[REDACTED_PATH]')
    .replace(/(?:\/Users\/|\/home\/|\/root\/)[^\s"'`<>|]+/gu, '[REDACTED_PATH]');

  const sensitive = extractSensitiveQuestionLiterals(out);
  const secrets = [...new Set([...sensitive.credentials, ...sensitive.numbers])]
    .sort((a, b) => b.length - a.length);
  for (const token of secrets) {
    if (token) out = out.replaceAll(token, '[REDACTED]');
  }
  for (const email of new Set(extractEmails(out))) {
    if (email) out = out.replaceAll(email, '[REDACTED_EMAIL]');
  }
  return out.trim();
}

function anonymizeMentions(text: string, anonymizer: SpeakerAnonymizer): string {
  return text.replace(/\[@at:(\d{1,20})\]/gu, (_full, qq: string) => `@${anonymizer.alias(qq)}`);
}

export interface RedactedGapForDream {
  readonly gapId: number;
  readonly signal: KnowledgeGapSignal;
  readonly speaker: string;
  readonly question: string;
  readonly replyExcerpt?: string;
  readonly localQueries: readonly string[];
  readonly toolsUsed: readonly string[];
  readonly evidenceCount: number;
  readonly recordedAt: number;
}

export interface RedactedMessageForDream {
  readonly ref: string;
  readonly replyToRef?: string;
  readonly speaker: string;
  readonly text: string;
  readonly mediaSummary?: string;
  readonly receivedAt: number;
}

export function anonymizeGapRecords(
  records: readonly KnowledgeGapRecord[],
  anonymizer: SpeakerAnonymizer,
): RedactedGapForDream[] {
  return records.map(record => ({
    gapId: record.id,
    signal: record.signal,
    speaker: anonymizer.alias(record.senderId),
    question: redactForDream(anonymizeMentions(record.question, anonymizer)),
    ...(record.replyExcerpt ? { replyExcerpt: redactForDream(anonymizeMentions(record.replyExcerpt, anonymizer)) } : {}),
    localQueries: record.localQueries.map(redactForDream).filter(Boolean),
    toolsUsed: [...record.toolsUsed],
    evidenceCount: record.evidenceCount,
    recordedAt: record.recordedAt,
  }));
}

export function anonymizeGroupMessages(
  messages: readonly StoredGroupMessage[],
  anonymizer: SpeakerAnonymizer,
): RedactedMessageForDream[] {
  const refByMessageId = new Map<string, string>();
  messages.forEach((msg, index) => {
    refByMessageId.set(msg.messageId, `M${index + 1}`);
  });
  return messages.map((msg, index) => {
    const ref = `M${index + 1}`;
    const replyToRef = msg.replyToId ? refByMessageId.get(msg.replyToId) : undefined;
    const mediaSummary = msg.mediaSummary ? redactForDream(anonymizeMentions(msg.mediaSummary, anonymizer)) : undefined;
    return {
      ref,
      ...(replyToRef ? { replyToRef } : {}),
      speaker: anonymizer.alias(msg.senderId),
      text: redactForDream(anonymizeMentions(msg.text, anonymizer)),
      ...(mediaSummary ? { mediaSummary } : {}),
      receivedAt: msg.receivedAt,
    };
  });
}
