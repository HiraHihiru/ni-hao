import net from 'node:net';
import { appendFileSync } from 'node:fs';
import { nativeResponse } from './openai-native-response.ts';
import { openaiResponse } from './openai-response.ts';
import { isTaskChoiceRequest, syntheticTaskChoiceResponse } from './task-choice-wire.ts';

net.Socket.prototype.connect = function () { throw new Error('CACHE_FIXTURE_NETWORK_DENIED'); };
globalThis.fetch = async (url, init) => {
  if (String(url) !== 'https://cache-model.invalid/responses') throw new Error('Unexpected cache fixture destination');
  const wire = JSON.parse(init.body);
  appendFileSync(process.env.QQBOT_CACHE_WIRE_LOG, JSON.stringify(wire) + '\n');
  if (isTaskChoiceRequest(wire)) return syntheticTaskChoiceResponse(wire);
  const blocks = wire.input.filter(item => item.role === 'user').flatMap(item => Array.isArray(item.content) ? item.content.map(part => JSON.parse(part.text)) : [JSON.parse(item.content)]);
  const control = blocks.findLast(item => item.kind === 'control');
  const round = blocks.findLast(item => item.kind === 'round' && item.turn === control.turn);
  let action;
  if (round.question === '第一轮合成问题') {
    action = control.execution.step === 1 ? { kind: 'local-search', query: '数据库' } : { kind: 'answered', text: '可以存入数据库。', evidenceIds: control.evidenceIds };
  } else action = { kind: 'chat', text: '可以继续讨论。' };
  const usage = { input_tokens: 2000, output_tokens: 20, input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 500, cache_write_tokens_details: { ttl_30m_tokens: 500, ttl_12h_tokens: 0 } } };
  return wire.tools ? nativeResponse([{ id: `call_${control.execution.step}`, name: action.kind === 'local-search' ? 'local_search' : 'finish', input: action.kind === 'local-search' ? { query: action.query } : action }], usage) : openaiResponse(action, 'completed', usage);
};
