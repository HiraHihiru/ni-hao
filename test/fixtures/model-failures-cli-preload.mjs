let calls = 0;

globalThis.fetch = async (url) => {
  if (String(url) !== 'https://failure-model.invalid/chat/completions') throw new Error('Unexpected failure fixture destination');
  calls++;
  if (process.env.QQBOT_FAILURE_MODE === 'last-unknown' && calls === 8) return Response.json({ choices: [{ message: { content: '{"kind":"unknown"}' }, finish_reason: 'stop' }] });
  if (process.env.QQBOT_FAILURE_MODE === 'request') return Response.json({ error: { message: 'Bearer SECRET_CANARY PRIVATE_PROMPT', code: 'rate_limit_exceeded' } }, { status: 429 });
  if (process.env.QQBOT_FAILURE_MODE === 'no-output') return Response.json({ id: 'failure', object: 'chat.completion', created: 0, model: 'synthetic',
    choices: [{ index: 0, message: { role: 'assistant', content: calls === 1 ? '' : '{"kind":"unknown"}' }, finish_reason: calls === 1 ? 'length' : 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: calls === 1 ? 0 : 1, total_tokens: calls === 1 ? 1 : 2 } });
  if (process.env.QQBOT_FAILURE_MODE === 'conflict-recover') {
    const content = calls === 1 ? '{"kind":"search","query":"SECRET_CANARY"}{"kind":"local-search"}' : calls === 2 ? '{"kind":"local-search"}' : '{"kind":"chat","text":"恢复后有效回应"}';
    return Response.json({ id: 'failure', object: 'chat.completion', created: 0, model: 'synthetic',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  }
  return Response.json({ id: 'failure', object: 'chat.completion', created: 0, model: 'synthetic',
    choices: [{ index: 0, message: { role: 'assistant', content: '{"kind":"search","query":"SECRET_CANARY"}{"kind":"unknown"}' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
};
