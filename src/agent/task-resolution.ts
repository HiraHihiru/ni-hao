import { z } from 'zod';
import type { TaskChoice, TaskChoiceInput } from './domain.ts';
import { conversationSchema } from '../memory/conversation.ts';
import { clarifySchema } from '../model/model-schema.ts';
import { ModelFailureError } from '../model/model-failure.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import { PROMPT_REQUEST_BYTES, PROMPT_REQUEST_CHARS } from './prompt-context.ts';

export const taskChoiceWireSchema = z.object({
  needsClarification: z.boolean(), task: z.enum(['current', 'pending']),
  question: z.string().max(500), options: clarifySchema.shape.options,
}).strict();
const taskChoiceSchema = z.union([z.object({ kind: z.literal('ready') }).strict(), clarifySchema]);
const invalid = () => new ModelFailureError({ kind: 'format', code: 'invalid-action' });

import { taskChoiceInstructions } from '../model/prompts.ts';
export { taskChoiceInstructions };

export function taskChoicePrompt(input: TaskChoiceInput): string {
  const { localQuestion, evidence } = input;
  if (!localQuestion.trim() || localQuestion.length > 4000 || evidence.length > SEARCH_BUDGET.evidenceCount || evidence.some(item => item.text.length > SEARCH_BUDGET.excerptChars || item.title.length > 200 || item.locator.length > 300 || item.id.length > 100) || evidence.reduce((size, item) => size + item.text.length, 0) > SEARCH_BUDGET.evidenceChars) throw invalid();
  const conversation = conversationSchema.safeParse({ history: input.conversation.history, ...(input.conversation.pending ? { pending: input.conversation.pending } : {}) });
  if (!conversation.success) throw invalid();
  const prompt = JSON.stringify({ question: localQuestion, pending: conversation.data.pending ?? null, history: conversation.data.history, evidence: evidence.map(item => ({ id: item.id, title: item.title, locator: item.locator, text: item.text, ...(item.url ? { url: item.url } : {}) })) });
  if (prompt.length > PROMPT_REQUEST_CHARS || Buffer.byteLength(prompt) > PROMPT_REQUEST_BYTES) throw invalid();
  return prompt;
}

export function validateTaskChoice(value: unknown, input: TaskChoiceInput): TaskChoice {
  const parsed = taskChoiceSchema.safeParse(value);
  if (!parsed.success || (parsed.data.kind === 'clarify' && parsed.data.task === 'pending' && !input.conversation.pending)) throw invalid();
  return parsed.data;
}

export function parseTaskChoice(value: unknown, input: TaskChoiceInput): TaskChoice {
  const parsed = taskChoiceWireSchema.safeParse(value);
  if (!parsed.success) throw invalid();
  const wire = parsed.data;
  if (!wire.needsClarification) {
    if (wire.question !== '' || wire.options.length) throw invalid();
    return { kind: 'ready' };
  }
  return validateTaskChoice({ kind: 'clarify', task: wire.task, text: wire.question, options: wire.options }, input);
}
