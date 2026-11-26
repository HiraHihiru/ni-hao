import { appendFileSync } from 'node:fs';
import { ModelFailureError } from '../../src/model/model-failure.ts';

globalThis.fetch = async (url, options) => {
  if (String(url) !== 'https://synthetic-model.invalid/chat/completions') throw new Error('Unexpected acceptance fixture destination');
  if (new Headers(options.headers).get('authorization') !== 'Bearer synthetic') throw new Error('Unexpected acceptance fixture credential');
  appendFileSync(process.env.QQBOT_ACCEPTANCE_LOG, 'model-call\n');
  if (process.env.QQBOT_ACCEPTANCE_MODE === 'timeout') throw new ModelFailureError({ kind: 'request', code: 'timeout' });
  return Response.json({ error: { message: 'Bearer SECRET_CANARY PRIVATE_PROMPT', code: 'rate_limit_exceeded' } }, { status: 429 });
};
