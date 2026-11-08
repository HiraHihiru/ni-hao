import { z } from 'zod';
import type { Question } from './domain.ts';
import { promptEpochSchema } from './prompt-context.ts';
import { historyBrowserSchema } from './history-browser.ts';

export const CONVERSATION_TTL_MS = 15 * 60 * 1000;
export const CONVERSATION_CAP = 256;
export const CONVERSATION_CHARS = 8000;
const pendingSchema = z.object({ originalQuestion: z.string().min(1).max(4000), prompt: z.string().min(1).max(500), options: z.array(z.string().trim().min(1).max(160)).min(2).max(5).refine(values => new Set(values).size === values.length) }).strict();
export const conversationSchema = z.object({
  history: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().max(6000) }).strict()).max(6),
  pending: pendingSchema.optional(),
  promptEpoch: promptEpochSchema.optional(),
  browser: historyBrowserSchema.optional(),
}).strict().refine(value => JSON.stringify(value).length <= CONVERSATION_CHARS);
export type ConversationState = z.infer<typeof conversationSchema>;
export type PendingClarification = z.infer<typeof pendingSchema>;

export function conversationKey(selfId: string, question: Question): string | undefined {
  return question.senderId ? JSON.stringify([selfId, question.group, question.senderId]) : undefined;
}

export function boundedConversation(value: ConversationState): ConversationState {
  const result: ConversationState = { history: value.history.slice(-6).map(item => ({ ...item })), ...(value.pending ? { pending: { ...value.pending, options: [...value.pending.options] } } : {}), ...(value.promptEpoch ? { promptEpoch: value.promptEpoch } : {}), ...(value.browser ? { browser: structuredClone(value.browser) } : {}) };
  if (JSON.stringify(result).length > CONVERSATION_CHARS) delete result.promptEpoch;
  while (JSON.stringify(result).length > CONVERSATION_CHARS && result.history.length) result.history.splice(0, 2);
  if (JSON.stringify(result).length > CONVERSATION_CHARS) delete result.pending;
  return result;
}

export function confirmedConversation(previous: ConversationState, user: string, assistant: string, pending?: PendingClarification): ConversationState {
  return boundedConversation({ history: [...previous.history, { role: 'user', text: user.slice(0, 4000) }, { role: 'assistant', text: assistant.slice(0, 6000) }], ...(pending ? { pending } : {}), ...(previous.browser ? { browser: previous.browser } : {}) });
}

export function resolveConversation(question: string, state: ConversationState): { localQuestion: string; publicOrigin: string; originalQuestion: string } {
  const pending = state.pending;
  const ordinal = question.trim().normalize('NFKC').match(/^(?:第\s*)?([1-5一二三四五两])\s*(?:个|种|项)?[。.!！]?$/u)?.[1];
  const index = ordinal ? '一二三四五'.indexOf(ordinal === '两' ? '二' : ordinal) + 1 || Number(ordinal) : 0;
  const selected = pending && index > 0 ? pending.options[index - 1] : undefined;
  const selection = selected ? `\n用户选择：${selected}` : '';
  return {
    localQuestion: selected ? `${pending!.originalQuestion.slice(0, 4000 - selection.length)}${selection}` : question,
    publicOrigin: selected ? `${pending!.originalQuestion}\n${question}` : question,
    originalQuestion: selected ? pending!.originalQuestion : question,
  };
}
