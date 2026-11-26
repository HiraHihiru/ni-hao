import { openaiResponse } from './openai-response.ts';
import { nativeResponse } from './openai-native-response.ts';

export const syntheticReadyWire = { needsClarification: false, task: 'current', question: '', options: [] };
export function isTaskChoiceRequest(wire: any): boolean {
  return wire.tools?.some((tool: any) => tool.name === 'resolve_task') || Boolean(wire.text?.format?.schema?.properties?.needsClarification) || Boolean(wire.response_format?.json_schema?.schema?.properties?.needsClarification);
}
export function syntheticTaskChoiceResponse(wire: any) {
  return wire.tools ? nativeResponse([{ id: 'call_task_choice', name: 'resolve_task', input: syntheticReadyWire }]) : openaiResponse(syntheticReadyWire, 'completed', undefined, false);
}

export function syntheticAgentInput(wire: any) {
  const inputs = wire.messages.filter((message: any) => message.role === 'user').map((message: any) => JSON.parse(message.content));
  const control = inputs.findLast((input: any) => input.kind === 'control');
  if (!control) return inputs.at(-1);
  const round = inputs.findLast((input: any) => input.kind === 'round' && input.turn === control.turn);
  const base = inputs.findLast((input: any) => input.kind === 'base');
  const evidence = inputs.filter((input: any) => input.kind === 'evidence').flatMap((input: any) => input.items).filter((item: any) => control.evidenceIds.includes(item.id));
  const recalled = inputs.filter((input: any) => input.kind === 'recalled').flatMap((input: any) => input.items).filter((item: any) => control.historyIds.includes(item.id));
  return { question: round.question, evidence, execution: control.execution,
    conversation: { ...base?.conversation, ...(round.pending ? { pending: round.pending } : {}) },
    ...(base?.preferences?.length ? { preferences: base.preferences } : {}), ...(recalled.length ? { recalled } : {}) };
}
