import type { KnowledgeStore } from '../knowledge/store.ts';
import {
  deterministicCompactionFallback,
  finalizeCompaction,
  selectCompactionSplit,
  shouldTriggerAsyncCompaction,
  shouldTriggerSyncCompaction,
  type SessionCompaction,
} from '../memory/compaction.ts';
import type { ConversationState } from '../memory/conversation.ts';
import type { MemoryScope } from '../memory/memory.ts';
import { COMPACTION_ASYNC_TIMEOUT_MS, COMPACTION_SYNC_TIMEOUT_MS } from '../model/model-settings.ts';
import { modelUsageContext } from '../model/model-usage.ts';
import type { AnswerModel } from './domain.ts';

interface CompactionParams {
  key: string;
  scope: MemoryScope;
  conversation: ConversationState;
  memoryRevision: number;
  historyRevision: number;
  conversationSeq: number;
  model: AnswerModel;
  store: KnowledgeStore;
  now: number;
  timeZone?: string;
}

async function buildCompaction(
  model: AnswerModel,
  previous: SessionCompaction | undefined,
  evictedTurns: ReturnType<typeof selectCompactionSplit>['evictedTurns'],
  now: number,
  timeZone: string | undefined,
  signal: AbortSignal,
): Promise<SessionCompaction> {
  if (!model.compactConversation) {
    return deterministicCompactionFallback(previous, evictedTurns, now);
  }
  try {
    const draft = await model.compactConversation({ previous, evictedTurns, now, timeZone }, signal);
    return finalizeCompaction(draft, previous, evictedTurns, now);
  } catch {
    return deterministicCompactionFallback(previous, evictedTurns, now);
  }
}

export class CompactionRunner {
  private inFlight = new Map<string, Promise<void>>();

  async maybeCompactBeforeTurn(params: CompactionParams & { signal?: AbortSignal }): Promise<ConversationState> {
    if (!shouldTriggerSyncCompaction(params.conversation)) return params.conversation;
    const { evictedTurns, keptTurns } = selectCompactionSplit(params.conversation.history);
    if (!evictedTurns.length) return params.conversation;
    const timeoutSignal = AbortSignal.any([...(params.signal ? [params.signal] : []), AbortSignal.timeout(COMPACTION_SYNC_TIMEOUT_MS)]);
    const compaction = await buildCompaction(params.model, params.conversation.compaction, evictedTurns, params.now, params.timeZone, timeoutSignal);
    const committed = params.store.commitCompaction({
      key: params.key,
      scope: params.scope,
      expectedMemoryRevision: params.memoryRevision,
      expectedHistoryRevision: params.historyRevision,
      expectedConversationSeq: params.conversationSeq,
      keptHistory: keptTurns,
      compaction,
      now: params.now,
    });
    return committed ? params.store.readConversation(params.key, params.now) : params.conversation;
  }

  schedulePostConfirmCompaction(params: CompactionParams & { triggerQuestionKey: string }): void {
    if (this.inFlight.has(params.key) || !shouldTriggerAsyncCompaction(params.conversation.history)) return;
    const { evictedTurns, keptTurns } = selectCompactionSplit(params.conversation.history);
    if (!evictedTurns.length) return;
    const task = (async () => {
      try {
        const signal = AbortSignal.timeout(COMPACTION_ASYNC_TIMEOUT_MS);
        const compaction = await modelUsageContext.run(
          usage => {
            try { params.store.recordModelUsage(params.triggerQuestionKey, usage); } catch {}
          },
          () => buildCompaction(params.model, params.conversation.compaction, evictedTurns, params.now, params.timeZone, signal),
        );
        params.store.commitCompaction({
          key: params.key,
          scope: params.scope,
          expectedMemoryRevision: params.memoryRevision,
          expectedHistoryRevision: params.historyRevision,
          expectedConversationSeq: params.conversationSeq,
          keptHistory: keptTurns,
          compaction,
          now: params.now,
        });
      } catch {}
    })();
    this.inFlight.set(params.key, task);
    void task.finally(() => {
      if (this.inFlight.get(params.key) === task) this.inFlight.delete(params.key);
    });
  }

  async drain(): Promise<void> {
    while (this.inFlight.size) {
      await Promise.allSettled([...this.inFlight.values()]);
    }
  }
}
