import { appendFileSync } from 'node:fs';
import { isTaskChoiceRequest, syntheticReadyWire, syntheticAgentInput } from './task-choice-wire.ts';

globalThis.fetch = async (url, init) => {
  if (String(url) !== 'https://conversation-model.invalid/chat/completions') throw new Error('Unexpected conversation fixture destination');
  const request = JSON.parse(init.body);
  if (isTaskChoiceRequest(request)) return Response.json({ choices: [{ message: { role: 'assistant', content: JSON.stringify(syntheticReadyWire) }, finish_reason: 'stop' }] });
  const input = syntheticAgentInput(request);
  appendFileSync(process.env.QQBOT_CONVERSATION_LOG, JSON.stringify(input) + '\n');
  let action;
  if (input.question === '你好') action = { kind: 'chat', text: '你好，我可以帮你查资料。' };
  else if (input.evidence.length) action = { kind: 'answered', text: '长期记忆使用持久化存储。', evidenceIds: input.evidence.map(item => item.id) };
  else if (/第二|长期记忆/.test(input.question)) action = { kind: 'local-search' };
  else action = { kind: 'clarify', task: 'current', text: '你指短期上下文还是长期记忆？', options: ['短期上下文', '长期记忆'] };
  return Response.json({ id: 'conversation', object: 'chat.completion', created: 0, model: 'synthetic',
    choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(action) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
};
