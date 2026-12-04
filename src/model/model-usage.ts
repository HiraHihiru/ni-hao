import { AsyncLocalStorage } from 'node:async_hooks';
import type { LanguageModelUsage } from 'ai';
import { z } from 'zod';

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const modelUsageSchema = z.object({
  provider: z.enum(['openai', 'commandcode']),
  kind: z.enum(['turn', 'compaction']).optional(),
  inputTokens: count.optional(), outputTokens: count.optional(),
  cachedInputTokens: count.optional(), cacheWriteTokens: count.optional(),
  cacheWrite30mTokens: count.optional(), cacheWrite12hTokens: count.optional(),
  durationMs: count,
}).strict();
export type ModelUsage = z.infer<typeof modelUsageSchema>;
export const modelUsageContext = new AsyncLocalStorage<(usage: ModelUsage) => void>();

export function modelUsage(provider: ModelUsage['provider'], usage: LanguageModelUsage, durationMs: number, kind?: ModelUsage['kind']): ModelUsage {
  const parsedDetails = z.object({ cached_tokens: z.unknown().optional(), cache_write_tokens: z.unknown().optional(), cache_write_tokens_details: z.object({ ttl_30m_tokens: z.unknown().optional(), ttl_12h_tokens: z.unknown().optional() }).nullish() }).safeParse(usage.raw?.input_tokens_details);
  const details = parsedDetails.success ? parsedDetails.data : undefined;
  const parsedCompatibleDetails = z.object({ cached_tokens: z.unknown().optional() }).safeParse(usage.raw?.prompt_tokens_details);
  const writes = details?.cache_write_tokens_details;
  const value: ModelUsage = { provider, ...(kind ? { kind } : {}), durationMs: Math.max(0, Math.round(durationMs)) };
  const fields = {
    inputTokens: usage.raw?.[provider === 'openai' ? 'input_tokens' : 'prompt_tokens'], outputTokens: usage.raw?.[provider === 'openai' ? 'output_tokens' : 'completion_tokens'],
    cachedInputTokens: provider === 'openai' ? details?.cached_tokens : parsedCompatibleDetails.success ? parsedCompatibleDetails.data.cached_tokens : undefined,
    cacheWriteTokens: provider === 'openai' ? details?.cache_write_tokens : undefined,
    cacheWrite30mTokens: writes?.ttl_30m_tokens, cacheWrite12hTokens: writes?.ttl_12h_tokens,
  };
  for (const [key, item] of Object.entries(fields)) {
    const parsed = count.safeParse(item);
    if (parsed.success) Object.assign(value, { [key]: parsed.data });
  }
  return value;
}

export function reportModelUsage(value: ModelUsage): void {
  const usage = modelUsageSchema.parse(value);
  try { modelUsageContext.getStore()?.(usage); }
  catch { console.error('{"type":"model-usage","status":"write-failed"}'); }
}
