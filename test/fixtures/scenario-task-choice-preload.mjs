import net from 'node:net';
import { isTaskChoiceRequest, syntheticReadyWire, syntheticAgentInput } from './task-choice-wire.ts';

net.Socket.prototype.connect = function () { throw new Error('SCENARIO_TASK_CHOICE_NETWORK_DENIED'); };
globalThis.fetch = async (url, init) => {
  if (String(url) !== 'https://scenario-task-choice.invalid/chat/completions') throw new Error('Unexpected scenario fixture destination');
  const wire = JSON.parse(init.body);
  if (isTaskChoiceRequest(wire) && process.env.QQBOT_TEST_RESOLVER_FAILURE === 'true') return Response.json({ error: { message: 'PRIVATE_RESOLVER_ERROR' } }, { status: 429 });
  const input = isTaskChoiceRequest(wire) ? null : syntheticAgentInput(wire);
  const action = isTaskChoiceRequest(wire) ? syntheticReadyWire : input.evidence.length
    ? { kind: 'answered', text: '青枫标准版允许3个并发任务。', evidenceIds: input.evidence.map(item => item.id) }
    : { kind: 'local-search', query: '青枫标准版并发任务' };
  return Response.json({ id: 'scenario-task-choice', object: 'chat.completion', created: 0, model: 'synthetic', choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(action) }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } });
};
