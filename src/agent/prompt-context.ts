import { createHash } from 'node:crypto';
import type { ChannelClearance } from '../boundary/access.ts';
import type { AgentContext, Evidence, ResolvedReplyContext } from './domain.ts';
import { EPOCH_MAX_ROUNDS, PROMPT_EPOCH_CHARS, PROMPT_REQUEST_CHARS, type ConversationState, type PromptBlock, type PromptEpoch } from '../memory/conversation.ts';
import { recentSourcesForControl } from '../memory/evidence-index.ts';
import type { ArchiveHint, RecallHit, Preference } from '../memory/memory.ts';
import { maskPromptBlocks } from '../model/observation-masking.ts';

export const PROMPT_FORMAT = 'qqbot-context-v9';
export const PROMPT_REQUEST_BYTES = 256 * 1024;
const FINAL_STEP_ALLOWED_TOOLS = ['reply_answer', 'reply_recalled', 'reply_unknown', 'reply_clarify', 'reply_chat', 'reply_contextual'] as const;
export interface PromptRequest { turn: string; blocks: readonly PromptBlock[] }
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const historyDigest = (conversation: ConversationState) => digest(JSON.stringify({
  history: conversation.history,
  ...(conversation.pending ? { pending: conversation.pending } : {}),
  ...(conversation.compaction ? { compaction: conversation.compaction } : {}),
}));
export const promptHandle = (turn: string, id: string) => `${turn}/${id}`;

export interface ExecutionTime {
  currentDate: string;
  currentTime: string;
  timeZone: string;
}

function resolveExecutionTimeFormatter(timeZone?: string): { formatter: Intl.DateTimeFormat; timeZone: string } {
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  };
  const fallback = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const candidate = timeZone?.trim();
  if (candidate) {
    try {
      return { formatter: new Intl.DateTimeFormat('en-CA', { ...options, timeZone: candidate }), timeZone: candidate };
    } catch {
    }
  }
  return { formatter: new Intl.DateTimeFormat('en-CA', { ...options, timeZone: fallback }), timeZone: fallback };
}

export function formatExecutionTime(now: number, timeZone?: string): ExecutionTime {
  const { formatter, timeZone: tz } = resolveExecutionTimeFormatter(timeZone);
  const parts = new Map(formatter.formatToParts(now).map(part => [part.type, part.value]));
  const part = (type: Intl.DateTimeFormatPartTypes, width = 2) => (parts.get(type) ?? '').padStart(width, '0');
  const year = part('year', 4);
  const month = part('month');
  const day = part('day');
  const hour = part('hour');
  const minute = part('minute');
  const second = part('second');
  const offsetMinutes = Math.round((Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)) - Math.floor(now / 1000) * 1000) / 60000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const absMinutes = Math.abs(offsetMinutes);
  const offset = offsetMinutes === 0
    ? 'Z'
    : `${sign}${String(Math.floor(absMinutes / 60)).padStart(2, '0')}:${String(absMinutes % 60).padStart(2, '0')}`;
  const currentDate = `${year}-${month}-${day}`;
  return { currentDate, currentTime: `${currentDate}T${hour}:${minute}:${second}${offset}`, timeZone: tz };
}

type PromptExecution = Pick<
  AgentContext,
  | 'toolPolicy'
  | 'step'
  | 'maxSteps'
  | 'remainingLocalSearches'
  | 'remainingLocalSourceReads'
  | 'remainingPublicSearches'
  | 'remainingHistorySearches'
  | 'remainingHistoryReads'
  | 'remainingGroupChatSearches'
  | 'now'
  | 'timeZone'
  | 'toolsUsed'
  | 'lastToolResult'
  | 'lastActionInvalid'
  | 'feedback'
  | 'recalledTopics'
  | 'replies'
  | 'recentGroupActivity'
  | 'groupChatHistory'
  | 'sourceCatalog'
  | 'sourceMap'
>;

export class PromptTurn {
  private blocks: PromptBlock[];
  private seen = new Set<string>();
  private rounds: number;
  private markers: number;
  private lastArchivedTopicsJson?: string;
  readonly turn: string;
  private input: { format: string; revision: number; groupRevision?: number; channelClearance?: ChannelClearance; key: string; question: string; preferences: readonly Preference[]; groupPreferences?: Readonly<{ defaultPersona?: string; hardPolicy?: string }>; conversation: ConversationState; archiveHint?: ArchiveHint; replyContext?: ResolvedReplyContext; files?: readonly { ref: string; name: string; size?: number }[]; forwards?: readonly { ref: string; summary?: string }[]; imageCount?: number; mediaWarnings?: readonly string[] };

  constructor(input: PromptTurn['input']) {
    this.input = input;
    this.turn = digest(input.key).slice(0, 16);
    const clearance: ChannelClearance = input.channelClearance ?? 'private';
    const epoch = input.conversation.promptEpoch;
    const valid = epoch && epoch.format === input.format && epoch.revision === input.revision && (epoch.groupRevision ?? 0) === (input.groupRevision ?? 0) && (epoch.channelClearance ?? 'private') === clearance && epoch.rounds < EPOCH_MAX_ROUNDS && epoch.history === historyDigest(input.conversation);
    this.blocks = valid ? epoch.blocks.map(item => ({ ...item })) : [];
    this.rounds = valid ? epoch.rounds + 1 : 1;
    this.markers = this.blocks.filter(item => item.checkpoint).length;
    const gp = input.groupPreferences && (input.groupPreferences.defaultPersona || input.groupPreferences.hardPolicy)
      ? { ...(input.groupPreferences.hardPolicy ? { hardPolicy: input.groupPreferences.hardPolicy } : {}), ...(input.groupPreferences.defaultPersona ? { defaultPersona: input.groupPreferences.defaultPersona } : {}) }
      : undefined;
    if (!valid) this.append({
      kind: 'base',
      preferences: input.preferences,
      ...(gp ? { groupPreferences: gp } : {}),
      ...(input.conversation.compaction ? { compaction: input.conversation.compaction } : {}),
      ...(input.archiveHint ? { archiveHint: input.archiveHint } : {}),
      conversation: { history: input.conversation.history },
    }, false);
    this.append({ kind: 'round', turn: this.turn, question: input.question, pending: input.conversation.pending ?? null, ...(input.replyContext ? { reply: input.replyContext } : {}), ...(input.files?.length ? { files: input.files } : {}), ...(input.forwards?.length ? { forwards: input.forwards } : {}), ...(input.imageCount ? { imageCount: input.imageCount } : {}), ...(input.mediaWarnings?.length ? { mediaWarnings: input.mediaWarnings } : {}) }, true);
  }

  private append(value: unknown, reusable: boolean): void {
    const checkpoint = reusable && this.markers < 3;
    if (checkpoint) this.markers++;
    this.blocks.push({ json: JSON.stringify(value), checkpoint });
  }

  request(evidence: readonly Evidence[], recalled: readonly RecallHit[], execution: PromptExecution): PromptRequest {
    this.appendCurrent(evidence, recalled, execution);
    let serialized = JSON.stringify(this.blocks);
    if (this.blocks.length > 128 || serialized.length > PROMPT_REQUEST_CHARS || Buffer.byteLength(serialized) > PROMPT_REQUEST_BYTES) {
      const fresh = new PromptTurn({
        ...this.input,
        conversation: {
          history: this.input.conversation.history,
          ...(this.input.conversation.compaction ? { compaction: this.input.conversation.compaction } : {}),
          ...(this.input.conversation.recentEvidence?.length ? { recentEvidence: this.input.conversation.recentEvidence } : {}),
          ...(this.input.conversation.pending ? { pending: this.input.conversation.pending } : {}),
        },
      });
      fresh.appendCurrent(evidence, recalled, execution);
      this.blocks = fresh.blocks; this.seen = fresh.seen; this.markers = fresh.markers; this.rounds = 1; this.lastArchivedTopicsJson = fresh.lastArchivedTopicsJson;
      serialized = JSON.stringify(this.blocks);
    }
    if (serialized.length > PROMPT_REQUEST_CHARS || Buffer.byteLength(serialized) > PROMPT_REQUEST_BYTES) {
      const masked = maskPromptBlocks(this.blocks, PROMPT_REQUEST_CHARS, PROMPT_REQUEST_BYTES);
      this.blocks = masked.blocks;
      serialized = JSON.stringify(this.blocks);
    }
    if (serialized.length > PROMPT_REQUEST_CHARS || Buffer.byteLength(serialized) > PROMPT_REQUEST_BYTES) throw new Error('Prompt request exceeds context limit');
    return { turn: this.turn, blocks: this.blocks.map(item => ({ ...item })) };
  }

  private appendCurrent(evidence: readonly Evidence[], recalled: readonly RecallHit[], execution: PromptExecution): void {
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
    const includeTurnStatic = (execution.step ?? 1) < 2;
    const timing = includeTurnStatic
      ? (typeof execution.now === 'number' && Number.isFinite(execution.now)
          ? (() => {
              const formatted = formatExecutionTime(execution.now, execution.timeZone);
              return { ...(formatted.currentTime ? {} : { now: execution.now }), ...formatted };
            })()
          : { ...(execution.timeZone ? { timeZone: execution.timeZone } : {}) })
      : {};
    const isFinalStep = execution.maxSteps !== undefined && execution.step !== undefined && execution.step >= execution.maxSteps;
    const isPenultimateStep = !isFinalStep && execution.maxSteps !== undefined && execution.step !== undefined && execution.maxSteps >= 3 && execution.step === execution.maxSteps - 1;
    const status = {
      ...(includeTurnStatic ? { toolPolicy: execution.toolPolicy } : {}),
      step: execution.step,
      ...(includeTurnStatic && execution.maxSteps !== undefined ? { maxSteps: execution.maxSteps } : {}),
      ...(isPenultimateStep ? { stepsRemaining: 2 } : {}),
      ...(isFinalStep ? { finalStep: true, allowedTools: FINAL_STEP_ALLOWED_TOOLS } : {}),
      ...(execution.remainingLocalSearches !== undefined ? { remainingLocalSearches: isFinalStep ? 0 : execution.remainingLocalSearches } : {}),
      ...(execution.remainingLocalSourceReads !== undefined ? { remainingLocalSourceReads: isFinalStep ? 0 : execution.remainingLocalSourceReads } : {}),
      ...(execution.remainingPublicSearches !== undefined ? { remainingPublicSearches: isFinalStep ? 0 : execution.remainingPublicSearches } : {}),
      ...(execution.remainingHistorySearches !== undefined ? { remainingHistorySearches: isFinalStep ? 0 : execution.remainingHistorySearches } : {}),
      ...(execution.remainingHistoryReads !== undefined ? { remainingHistoryReads: isFinalStep ? 0 : execution.remainingHistoryReads } : {}),
      ...(execution.remainingGroupChatSearches !== undefined ? { remainingGroupChatSearches: isFinalStep ? 0 : execution.remainingGroupChatSearches } : {}),
      ...timing,
      toolsUsed: [...execution.toolsUsed],
      lastToolResult: execution.lastToolResult,
      lastActionInvalid: execution.lastActionInvalid,
    };
    const recalledIds = new Set(recalled.map(item => item.id));
    const compactionHistoryIds = includeTurnStatic
      ? (this.input.conversation.compaction?.referencedHistoryIds ?? [])
          .filter(id => !recalledIds.has(id))
          .map(id => promptHandle(this.turn, id))
      : [];
    const recentSources = includeTurnStatic
      ? recentSourcesForControl(this.input.conversation.recentEvidence, this.input.channelClearance ?? 'private')
      : [];
    const rawArchivedTopics = execution.recalledTopics?.length
      ? execution.recalledTopics.map(item => ({
          id: item.id,
          topic: item.topic,
          summary: item.summary,
          decisions: item.decisions,
          historyIds: item.referencedHistoryIds.map(id => promptHandle(this.turn, id)),
          archivedAt: item.archivedAt,
          ...(item.taint === 'private' ? { taint: 'private' as const } : {}),
        }))
      : undefined;
    const rawArchivedTopicsJson = rawArchivedTopics ? JSON.stringify(rawArchivedTopics) : undefined;
    const archivedTopics = rawArchivedTopics && rawArchivedTopicsJson !== this.lastArchivedTopicsJson
      ? rawArchivedTopics
      : undefined;
    if (archivedTopics && rawArchivedTopicsJson) this.lastArchivedTopicsJson = rawArchivedTopicsJson;
    const activePreferences = includeTurnStatic && this.input.preferences.length
      ? this.input.preferences.map(item => item.text)
      : undefined;
    this.append({
      kind: 'control',
      turn: this.turn,
      ...(includeTurnStatic ? { currentQuestion: this.input.question } : {}),
      execution: status,
      evidenceIds: evidence.map(item => promptHandle(this.turn, item.id)),
      historyIds: recalled.map(item => promptHandle(this.turn, item.id)),
      ...(compactionHistoryIds.length ? { compactionHistoryIds } : {}),
      ...(recentSources.length ? { recentSources } : {}),
      ...(archivedTopics?.length ? { archivedTopics } : {}),
      ...(includeTurnStatic && execution.recentGroupActivity ? { recentGroupActivity: execution.recentGroupActivity } : {}),
      ...(includeTurnStatic && execution.groupChatHistory ? { groupChatHistory: execution.groupChatHistory } : {}),
      ...(includeTurnStatic && execution.sourceCatalog ? { sourceCatalog: execution.sourceCatalog.total > 0 ? execution.sourceCatalog : { total: 0 } } : {}),
      ...(includeTurnStatic && execution.sourceMap?.length ? { sourceMap: execution.sourceMap } : {}),
      ...(includeTurnStatic && this.input.groupPreferences?.hardPolicy ? { activeGroupPolicy: this.input.groupPreferences.hardPolicy } : {}),
      ...(includeTurnStatic && this.input.groupPreferences?.defaultPersona ? { activeGroupPersona: this.input.groupPreferences.defaultPersona } : {}),
      ...(activePreferences ? { activePreferences } : {}),
    }, false);
  }

  confirmed(reply: string, conversation: ConversationState): PromptEpoch | undefined {
    if (JSON.stringify(conversation.history.slice(0, this.input.conversation.history.length)) !== JSON.stringify(this.input.conversation.history)) return;
    if (JSON.stringify(conversation.compaction ?? null) !== JSON.stringify(this.input.conversation.compaction ?? null)) return;
    const dialogue = this.blocks.filter(block => ['base', 'round', 'confirmed-reply'].includes(JSON.parse(block.json).kind));
    const rawBlocks = [...dialogue, { json: JSON.stringify({ kind: 'confirmed-reply', turn: this.turn, text: reply }), checkpoint: false }];
    let lastRound = -1;
    for (let i = 0; i < rawBlocks.length; i++) {
      if (JSON.parse(rawBlocks[i]!.json).kind === 'round') lastRound = i;
    }
    const blocks = rawBlocks.map((block, index) => ({ json: block.json, checkpoint: index === lastRound }));
    const channelClearance: ChannelClearance = this.input.channelClearance ?? 'private';
    const epoch: PromptEpoch = { format: this.input.format, revision: this.input.revision, ...(this.input.groupRevision ? { groupRevision: this.input.groupRevision } : {}), channelClearance, rounds: this.rounds, history: historyDigest(conversation), blocks };
    return blocks.length <= 128 && JSON.stringify(epoch).length <= PROMPT_EPOCH_CHARS ? epoch : undefined;
  }
}
