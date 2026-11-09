import net from 'node:net';
import { nativeResponse } from './openai-native-response.ts';

net.Socket.prototype.connect = function () { throw new Error('FOLLOWUP_FIXTURE_NETWORK_DENIED'); };
globalThis.fetch = async (url, init) => {
  if (String(url) !== 'https://followup-model.invalid/responses') throw new Error('Unexpected fixture destination');
  const wire = JSON.parse(init.body);
  const blocks = wire.input.filter(item => item.role === 'user').flatMap(item => item.content.map(part => JSON.parse(part.text)));
  const control = blocks.findLast(item => item.kind === 'control');
  const round = blocks.findLast(item => item.kind === 'round' && item.turn === control.turn);
  let name = 'finish';
  let input;
  if (round.question === '资料说明什么') {
    if (!control.evidenceIds.length) { name = 'local_search'; input = { query: '引用' }; }
    else input = { kind: 'answered', text: `资料说明应使用应用来源。cite${control.evidenceIds[0]}`, evidenceIds: control.evidenceIds };
  } else if (round.question === '拒绝查询') {
    name = 'public_search'; input = { query: 'PRIVATE_CANARY_ABSENT_FROM_USER' };
  } else input = { kind: 'chat', text: '合成回应。' };
  return nativeResponse([{ id: `call_${control.execution.step}`, name, input }]);
};
