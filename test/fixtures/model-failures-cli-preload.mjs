globalThis.fetch = async (url) => {
  if (String(url) !== 'https://failure-model.invalid/chat/completions') throw new Error('Unexpected failure fixture destination');
  if (process.env.QQBOT_FAILURE_MODE === 'request') return Response.json({ error: { message: 'Bearer SECRET_CANARY PRIVATE_PROMPT', code: 'rate_limit_exceeded' } }, { status: 429 });
  return Response.json({ id: 'failure', object: 'chat.completion', created: 0, model: 'synthetic',
    choices: [{ index: 0, message: { role: 'assistant', content: '{"kind":"search","query":"SECRET_CANARY"}{"kind":"unknown"}' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
};
