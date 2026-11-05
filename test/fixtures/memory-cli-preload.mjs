import net from 'node:net';
import { appendFileSync } from 'node:fs';

net.Socket.prototype.connect = function () { throw new Error('MEMORY_FIXTURE_NETWORK_DENIED'); };
globalThis.fetch = async (url, init) => {
  if (String(url) !== 'https://memory-model.invalid/chat/completions') throw new Error('Unexpected memory fixture destination');
  const request = JSON.parse(init.body);
  const input = JSON.parse(request.messages.find(message => message.role === 'user').content);
  appendFileSync(process.env.QQBOT_MEMORY_MODEL_LOG, JSON.stringify(input) + '\n');
  let action;
  if (input.question === '先讨论两种记忆') action = { kind: 'chat', text: '可以继续讨论长期记忆的方案。' };
  else if (input.question === '那后者怎么实现') {
    action = input.execution.step === 1 ? { kind: 'local-search', query: 'SYNTHETIC_NO_MATCH' }
      : input.execution.step === 2 ? { kind: 'local-search', query: '数据库' }
      : { kind: 'answered', text: '长期记忆可以存入数据库。', evidenceIds: input.evidence.map(item => item.id) };
  } else if (input.question === '回忆上次方案') {
    action = input.execution.step === 1 ? { kind: 'history-search', query: '数据库' }
      : input.recalled?.length ? { kind: 'recalled', text: '上次讨论了将长期记忆存入数据库。', historyIds: [input.recalled[0].id] }
      : { kind: 'unknown' };
  } else action = { kind: 'chat', text: input.preferences?.length ? '已按你的偏好简短回应。' : '你好。' };
  return Response.json({ id: 'memory-fixture', object: 'chat.completion', created: 0, model: 'synthetic', choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(action) }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
};
