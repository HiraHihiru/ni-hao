import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url, options) => {
  if (String(url) !== 'https://synthetic-model.invalid/chat/completions') throw new Error('Unexpected fixture destination');
  appendFileSync(process.env.QQBOT_OPS_MODEL_CALLS, 'call\n');
  if (process.env.QQBOT_OPS_MODEL_MODE === 'failed') return Response.json({ error: { message: 'PRIVATE_MODEL_ERROR' } }, { status: 429 });
  const request = JSON.parse(options.body);
  const context = JSON.parse(request.messages.at(-1).content);
  return Response.json({ id: 'synthetic', object: 'chat.completion', created: 1, model: 'synthetic', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ kind: 'answered', text: 'OPS_ACCEPTANCE grounded details.', evidenceIds: [context.evidence[0].id] }) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
};
