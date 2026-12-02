import { z } from 'zod';
import type { Question } from '../agent/domain.ts';
import { historyBrowserSchema } from './history-browser.ts';

export const PROMPT_REQUEST_CHARS = 96000;
const blockSchema = z.object({ json: z.string().max(PROMPT_REQUEST_CHARS).refine(value => {
  try { const block = JSON.parse(value); return block !== null && typeof block === 'object' && !Array.isArray(block) && ['base', 'round', 'context', 'evidence', 'recalled', 'control', 'confirmed-reply'].includes(block.kind); }
  catch { return false; }
}), checkpoint: z.boolean() }).strict();
const promptEpochSchema = z.object({
  format: z.string().max(200), revision: z.number().int().nonnegative(), rounds: z.number().int().min(1).max(3),
  history: z.string().regex(/^[a-f0-9]{64}$/), blocks: z.array(blockSchema).max(128),
}).strict().refine(value => value.blocks.filter(block => block.checkpoint).length <= 3);
export type PromptBlock = z.infer<typeof blockSchema>;
export type PromptEpoch = z.infer<typeof promptEpochSchema>;

export const CONVERSATION_TTL_MS = 15 * 60 * 1000;
export const CONVERSATION_CAP = 256;
const CONVERSATION_CHARS = 8000;
export type ConversationTaint = 'private';
const taintSchema = z.literal('private');
const pendingOptions = z.array(z.string().trim().min(1).max(160));
const pendingSchema = z.object({ originalQuestion: z.string().min(1).max(4000), localTask: z.string().min(1).max(4000).optional(), prompt: z.string().min(1).max(500), options: z.union([pendingOptions.length(0), pendingOptions.min(2).max(5)]).refine(values => new Set(values).size === values.length), publicWeb: z.literal('forbidden').optional(), taint: taintSchema.optional() }).strict();
export const conversationSchema = z.object({
  history: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().max(6000), taint: taintSchema.optional() }).strict()).max(6),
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

export function confirmedConversation(previous: ConversationState, user: string, assistant: string, pending?: PendingClarification, taint?: ConversationTaint): ConversationState {
  const tag = taint === 'private' ? { taint } : {};
  return boundedConversation({ history: [...previous.history, { role: 'user', text: user.slice(0, 4000), ...tag }, { role: 'assistant', text: assistant.slice(0, 6000), ...tag }], ...(pending ? { pending } : {}), ...(previous.browser ? { browser: previous.browser } : {}) });
}

export function resolveConversation(question: string, state: ConversationState): { localQuestion: string; publicOrigin: string; originalQuestion: string; selected: boolean; overflow: boolean } {
  const pending = state.pending;
  const ordinal = question.trim().normalize('NFKC').match(/^([1-5])$/u)?.[1];
  const index = ordinal ? Number(ordinal) : 0;
  const selected = pending && index > 0 ? pending.options[index - 1] : undefined;
  const selection = selected ? `\n用户选择：${selected}` : '';
  const localQuestion = selected ? `${pending!.localTask ?? pending!.originalQuestion}${selection}` : question;
  return {
    localQuestion: localQuestion.length > 4000 ? question : localQuestion,
    publicOrigin: selected ? `${pending!.originalQuestion}\n${question}` : question,
    originalQuestion: selected ? pending!.originalQuestion : question,
    selected: Boolean(selected),
    overflow: localQuestion.length > 4000,
  };
}

export function clarificationPending(question: string, state: ConversationState, resolved: ReturnType<typeof resolveConversation>, action: { task: 'current' | 'pending'; text: string; options: string[]; publicWeb?: 'forbidden'; taint?: ConversationTaint }): PendingClarification | undefined {
  const localTask = resolved.selected ? resolved.localQuestion : action.task === 'pending' && state.pending ? `${state.pending.localTask ?? state.pending.originalQuestion}\n用户补充：${question}` : question;
  if (resolved.overflow || localTask.length > 4000) return undefined;
  const pending = { originalQuestion: resolved.originalQuestion, ...(localTask !== resolved.originalQuestion ? { localTask } : {}), prompt: action.text.slice(0, 500), options: [...action.options], ...(action.publicWeb === 'forbidden' ? { publicWeb: 'forbidden' as const } : {}), ...(action.taint === 'private' ? { taint: 'private' as const } : {}) };
  return JSON.stringify({ history: [], pending, ...(state.browser ? { browser: state.browser } : {}) }).length <= CONVERSATION_CHARS ? pending : undefined;
}
