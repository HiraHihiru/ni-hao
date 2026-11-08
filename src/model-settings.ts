import type { ModelConfig } from './model.ts';

export function modelRequestSettings(env: Record<string, string | undefined>): Pick<ModelConfig, 'structuredOutput' | 'timeoutMs' | 'firstEventTimeoutMs' | 'progressTimeoutMs'> {
  const structuredOutput = env.OPENAI_STRUCTURED_OUTPUT ?? 'schema';
  if (structuredOutput !== 'schema' && structuredOutput !== 'prompt') throw new Error('OPENAI_STRUCTURED_OUTPUT must be schema or prompt');
  const result: ReturnType<typeof modelRequestSettings> = { structuredOutput };
  for (const [name, key] of [
    ['QQBOT_MODEL_TIMEOUT_MS', 'timeoutMs'],
    ['QQBOT_MODEL_FIRST_EVENT_TIMEOUT_MS', 'firstEventTimeoutMs'],
    ['QQBOT_MODEL_PROGRESS_TIMEOUT_MS', 'progressTimeoutMs'],
  ] as const) {
    const value = env[name];
    if (value === undefined) continue;
    if (!/^[0-9]+$/u.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > 120000) throw new Error(`${name} must be an integer from 1 to 120000`);
    result[key] = Number(value);
  }
  return result;
}
