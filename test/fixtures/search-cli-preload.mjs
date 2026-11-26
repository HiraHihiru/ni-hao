import dns from 'node:dns';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { appendFileSync } from 'node:fs';
import { isTaskChoiceRequest, syntheticReadyWire, syntheticAgentInput } from './task-choice-wire.ts';

const mode = process.env.QQBOT_SEARCH_FIXTURE_MODE;
const record = value => appendFileSync(process.env.QQBOT_SEARCH_FIXTURE_LOG, JSON.stringify(value) + '\n');
let modelCalls = 0;
let searches = 0;
dns.lookup = (hostname, options, callback) => {
  if (!['api.tavily.com', 'example.org'].includes(hostname)) throw new Error('Unexpected fixture DNS destination');
  callback(null, [{ address: '93.184.216.34', family: 4 }]);
};
https.request = (options, callback) => {
  if (!['api.tavily.com', 'example.org'].includes(options.hostname)) throw new Error('Unexpected fixture HTTPS destination');
  const request = new EventEmitter();
  let timer;
  let destroyed = false;
  request.destroy = error => {
    destroyed = true;
    clearTimeout(timer);
    record({ kind: 'request-destroyed', message: error?.message });
    if (error) request.emit('error', error);
  };
  request.end = body => {
    let text;
    let type;
    if (options.hostname === 'api.tavily.com') {
      searches++;
      const payload = JSON.parse(Buffer.from(body).toString());
      record({ kind: 'search', payload });
      const count = mode === 'deep' ? 5 : 1;
      const available = mode !== 'deep' || searches >= 4;
      text = JSON.stringify({ results: available ? Array.from({ length: count }, (_, index) => ({ url: `https://example.org/guide-${index}` })) : [] });
      type = 'application/json';
    } else {
      text = mode === 'deep'
        ? `<main><p>${'Background information. '.repeat(30_000)}</p><p>Agent memory retrieval requires 最小权限 and scoped evidence.</p></main>`
        : '<main><p>Agent memory requires 最小权限.</p></main>';
      record({ kind: 'page', path: options.path, bytes: Buffer.byteLength(text) });
      type = 'text/html';
    }
    const respond = () => {
      if (destroyed) return;
      const response = Readable.from([Buffer.from(text)]);
      response.statusCode = 200;
      response.headers = { 'content-type': type };
      callback(response);
    };
    if (mode === 'cancel') {
      timer = setTimeout(respond, 100);
      setImmediate(() => process.emit('SIGINT'));
    } else queueMicrotask(respond);
  };
  return request;
};
globalThis.fetch = async (url, init) => {
  if (String(url) !== 'https://synthetic-model.invalid/chat/completions') throw new Error('Unexpected fixture model destination');
  const payload = JSON.parse(init.body);
  if (isTaskChoiceRequest(payload)) return Response.json({ choices: [{ message: { role: 'assistant', content: JSON.stringify(syntheticReadyWire) }, finish_reason: 'stop' }] });
  modelCalls++;
  const input = syntheticAgentInput(payload);
  record({ kind: 'model', call: modelCalls, evidence: input.evidence });
  let action;
  if (mode === 'deep' && modelCalls === 1) action = { kind: 'local-search' };
  else if (input.evidence.length) action = { kind: 'answered', text: '公开资料要求最小权限。', evidenceIds: input.evidence.map(item => item.id) };
  else {
    const query = mode === 'deep' ? ['retries', 'workflow', 'evaluation', 'Agent memory'][Math.min(searches, 3)] : 'Agent memory';
    action = { kind: 'search', query };
  }
  return new Response(JSON.stringify({
    id: 'synthetic', object: 'chat.completion', created: 0, model: 'synthetic',
    choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(action) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }), { headers: { 'content-type': 'application/json' } });
};
syncBuiltinESMExports();
