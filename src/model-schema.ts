import { z } from 'zod';
import { SEARCH_BUDGET } from './search-budget.ts';

const answeredSchema = z.object({
  kind: z.literal('answered'),
  text: z.string().refine(value => value.trim().length > 0 && value.length <= 6000),
  evidenceIds: z.array(z.string()).max(SEARCH_BUDGET.evidenceCount),
});

export const modelResultSchema = z.discriminatedUnion('kind', [
  answeredSchema,
  z.object({ kind: z.literal('need-more') }),
  z.object({ kind: z.literal('unknown') }),
]);

export const agentActionSchema = z.discriminatedUnion('kind', [
  answeredSchema,
  z.object({ kind: z.literal('need-more') }),
  z.object({ kind: z.literal('unknown') }),
  z.object({ kind: z.literal('search'), query: z.string().max(160) }),
  z.object({ kind: z.literal('local-search') }),
  z.object({ kind: z.literal('invalid') }),
]);
