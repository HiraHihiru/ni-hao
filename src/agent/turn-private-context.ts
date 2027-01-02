import { isPrivateEvidence } from '../knowledge/source-policy.ts';
import { compactionPrivateTexts } from '../memory/compaction.ts';
import { evidenceIndexPrivateTexts } from '../memory/evidence-index.ts';
import type { TurnState } from './turn-state.ts';

export function recordPrivateContextTexts(state: TurnState, texts: readonly (string | undefined)[]): void {
  for (const raw of texts) {
    const value = raw?.trim();
    if (value && !state.privateToolTexts.includes(value)) {
      state.privateToolTexts.push(value);
    }
  }
}

export function collectPublicSearchContexts(state: TurnState): {
  publicContext: string[];
  privateContext: string[];
  sensitiveSources: string[];
} {
  const publicContext = state.evidence.filter(item => !isPrivateEvidence(item)).flatMap(item => [item.title, item.text]);
  const taintedHistory = state.conversation.history.filter(turn => turn.taint === 'private').map(turn => turn.text);
  const recentGroupFileNames = state.recentGroupActivity?.recentFiles?.map(file => file.name).filter(Boolean) ?? [];
  const recentGroupForwardSummaries = state.recentGroupActivity?.recentForwards
    ?.map(forward => forward.summary)
    .filter((summary): summary is string => Boolean(summary)) ?? [];
  const privateContext: string[] = [
    ...state.evidence.filter(isPrivateEvidence).flatMap(item => [item.title, item.text]),
    ...state.recalled.flatMap(item => [item.question, item.reply]),
    ...(state.recentGroupTaintMode === 'strict' ? state.recentGroupContext : []),
    ...state.preferences.map(item => item.text).filter(Boolean),
    ...(state.groupPreferences?.defaultPersona ? [state.groupPreferences.defaultPersona] : []),
    ...(state.groupPreferences?.hardPolicy ? [state.groupPreferences.hardPolicy] : []),
    ...recentGroupFileNames,
    ...recentGroupForwardSummaries,
    ...(state.conversation.pending
      ? state.conversation.pending.taint === 'private'
        ? [state.conversation.pending.localTask ?? '', state.conversation.pending.prompt, ...state.conversation.pending.options].filter(Boolean)
        : [state.conversation.pending.localTask ?? '', ...state.conversation.pending.options].filter(Boolean)
      : []),
    ...taintedHistory,
    ...compactionPrivateTexts(state.conversation.compaction),
    ...evidenceIndexPrivateTexts(state.conversation.recentEvidence),
    ...state.recalledTopics.flatMap(topic => [topic.topic, topic.summary, ...topic.decisions]),
    ...state.groupFileTexts,
    ...state.forwardTexts,
    ...state.privateCatalogTitles,
    ...state.privateMapTexts,
    ...state.privateToolTexts,
  ];
  const sensitiveSources = [
    ...(state.replyContext?.text ? [state.replyContext.text] : []),
    ...(state.recentGroupTaintMode !== 'strict' ? state.recentGroupContext : []),
  ];
  return { publicContext, privateContext, sensitiveSources };
}
