import type { KnowledgeGapSignal } from '../memory/knowledge-gaps.ts';
import type { TurnState } from './turn-state.ts';

const RAPID_FOLLOWUP_WINDOW_MS = 10 * 60 * 1000;

function detectGapSignal(state: TurnState, now: number): KnowledgeGapSignal | undefined {
  if (state.terminalOutcome === 'failed') return 'turn-failure';
  if (state.terminalOutcome === 'unknown') return 'unknown';
  if (
    state.terminalOutcome === 'answered'
    && state.toolsUsed.includes('local-search')
    && !state.evidence.some(item => item.kind === 'local')
    && state.usedEvidenceIds.some(id => state.evidence.find(item => item.id === id)?.kind === 'web')
  ) {
    return 'web-only-fallback';
  }
  if (
    state.previousTurnAt !== undefined
    && state.conversation.history.length > 0
    && now - state.previousTurnAt >= 0
    && now - state.previousTurnAt <= RAPID_FOLLOWUP_WINDOW_MS
  ) {
    return 'rapid-followup';
  }
  return undefined;
}

export function classifyAndRecordGap(state: TurnState, now: number): void {
  const signal = detectGapSignal(state, now);
  if (!signal) return;
  try {
    state.store.gaps.record(
      {
        group: state.question.group,
        messageKey: state.question.key,
        messageId: state.question.messageId,
        senderId: state.question.senderId,
        signal,
        question: state.effectiveText,
        replyExcerpt: state.text,
        localQueries: [...state.localQueries],
        toolsUsed: [...state.toolsUsed],
        evidenceCount: state.evidence.length,
      },
      now,
    );
  } catch {
    // Knowledge-gap logging never blocks or fails the online reply path.
  }
}
