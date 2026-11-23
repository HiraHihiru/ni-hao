import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AgentContext, Evidence } from './domain.ts';
import type { ConversationState } from '../memory/conversation.ts';
import type { RecallHit, Preference } from '../memory/memory.ts';

export const PROMPT_FORMAT = 'qqbot-context-v8';
export const PROMPT_REQUEST_CHARS = 96000;
export const PROMPT_REQUEST_BYTES = 256 * 1024;
const blockSchema = z.object({ json: z.string().max(PROMPT_REQUEST_CHARS).refine(value => {
  try { const block = JSON.parse(value); return block !== null && typeof block === 'object' && !Array.isArray(block) && ['base', 'round', 'context', 'evidence', 'recalled', 'control', 'confirmed-reply'].includes(block.kind); }
  catch { return false; }
}), checkpoint: z.boolean() }).strict();
export const promptEpochSchema = z.object({
  format: z.string().max(200), revision: z.number().int().nonnegative(), rounds: z.number().int().min(1).max(3),
  history: z.string().regex(/^[a-f0-9]{64}$/), blocks: z.array(blockSchema).max(128),
}).strict().refine(value => value.blocks.filter(block => block.checkpoint).length <= 3);
export type PromptBlock = z.infer<typeof blockSchema>;
export type PromptEpoch = z.infer<typeof promptEpochSchema>;
export interface PromptRequest { turn: string; blocks: readonly PromptBlock[] }
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const historyDigest = (conversation: ConversationState) => digest(JSON.stringify({ history: conversation.history, ...(conversation.pending ? { pending: conversation.pending } : {}) }));
export const promptHandle = (turn: string, id: string) => `${turn}/${id}`;

export class PromptTurn {
  private blocks: PromptBlock[];
  private seen = new Set<string>();
  private rounds: number;
  private markers: number;
  readonly turn: string;
  private input: { format: string; revision: number; key: string; question: string; preferences: readonly Preference[]; conversation: ConversationState };

  constructor(input: PromptTurn['input']) {
    this.input = input;
    this.turn = digest(input.key).slice(0, 16);
    const epoch = input.conversation.promptEpoch;
    const valid = epoch && epoch.format === input.format && epoch.revision === input.revision && epoch.rounds < 3 && epoch.history === historyDigest(input.conversation);
    this.blocks = valid ? epoch.blocks.map(item => ({ ...item })) : [];
    this.rounds = valid ? epoch.rounds + 1 : 1;
    this.markers = this.blocks.filter(item => item.checkpoint).length;
    if (!valid) this.append({ kind: 'base', preferences: input.preferences, conversation: { history: input.conversation.history } }, true);
    this.append({ kind: 'round', turn: this.turn, question: input.question, pending: input.conversation.pending ?? null }, true);
  }

  private append(value: unknown, reusable: boolean): void {
    const checkpoint = reusable && this.markers < 3;
    if (checkpoint) this.markers++;
    this.blocks.push({ json: JSON.stringify(value), checkpoint });
  }

  request(evidence: readonly Evidence[], recalled: readonly RecallHit[], execution: Pick<AgentContext, 'toolPolicy' | 'step' | 'now' | 'timeZone' | 'toolsUsed' | 'lastToolResult' | 'lastActionInvalid' | 'feedback' | 'replies'>): PromptRequest {
    this.appendCurrent(evidence, recalled, execution);
    let serialized = JSON.stringify(this.blocks);
    if (this.blocks.length > 128 || serialized.length > PROMPT_REQUEST_CHARS || Buffer.byteLength(serialized) > PROMPT_REQUEST_BYTES) {
      const fresh = new PromptTurn({ ...this.input, conversation: { history: this.input.conversation.history, ...(this.input.conversation.pending ? { pending: this.input.conversation.pending } : {}) } });
      fresh.appendCurrent(evidence, recalled, execution);
      this.blocks = fresh.blocks; this.seen = fresh.seen; this.markers = fresh.markers; this.rounds = 1;
      serialized = JSON.stringify(this.blocks);
    }
    if (serialized.length > PROMPT_REQUEST_CHARS || Buffer.byteLength(serialized) > PROMPT_REQUEST_BYTES) throw new Error('Prompt request exceeds context limit');
    return { turn: this.turn, blocks: this.blocks.map(item => ({ ...item })) };
  }

  private appendCurrent(evidence: readonly Evidence[], recalled: readonly RecallHit[], execution: Pick<AgentContext, 'toolPolicy' | 'step' | 'now' | 'timeZone' | 'toolsUsed' | 'lastToolResult' | 'lastActionInvalid' | 'feedback' | 'replies'>): void {
    for (const [kind, items] of [['evidence', evidence], ['recalled', recalled]] as const) {
      const added = items.filter(item => {
        const key = JSON.stringify([kind, item]);
        if (this.seen.has(key)) return false;
        this.seen.add(key);
        return true;
      });
      if (added.length) this.append({ kind, turn: this.turn, items: added.map(item => ({ ...item, id: promptHandle(this.turn, item.id) })) }, true);
    }
    if (execution.feedback || execution.replies?.length) this.append({ kind: 'context', turn: this.turn, feedback: execution.feedback, replies: execution.replies }, false);
    const status = { toolPolicy: execution.toolPolicy, step: execution.step, now: execution.now, ...(execution.timeZone ? { timeZone: execution.timeZone } : {}), toolsUsed: [...execution.toolsUsed], lastToolResult: execution.lastToolResult, lastActionInvalid: execution.lastActionInvalid };
    this.append({ kind: 'control', turn: this.turn, execution: status, evidenceIds: evidence.map(item => promptHandle(this.turn, item.id)), historyIds: recalled.map(item => promptHandle(this.turn, item.id)) }, false);
  }

  confirmed(reply: string, conversation: ConversationState): PromptEpoch | undefined {
    if (JSON.stringify(conversation.history.slice(0, this.input.conversation.history.length)) !== JSON.stringify(this.input.conversation.history)) return;
    const dialogue = this.blocks.filter(block => ['base', 'round', 'confirmed-reply'].includes(JSON.parse(block.json).kind));
    const blocks = [...dialogue, { json: JSON.stringify({ kind: 'confirmed-reply', turn: this.turn, text: reply }), checkpoint: dialogue.filter(block => block.checkpoint).length < 3 }];
    const epoch: PromptEpoch = { format: this.input.format, revision: this.input.revision, rounds: this.rounds, history: historyDigest(conversation), blocks };
    return blocks.length <= 128 && JSON.stringify({ ...conversation, promptEpoch: epoch }).length <= 8000 ? epoch : undefined;
  }
}
