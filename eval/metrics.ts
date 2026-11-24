type Entry = Record<string, unknown>;
const object = (value: unknown): Entry => value && typeof value === 'object' && !Array.isArray(value) ? value as Entry : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

export interface ModelPricingEntry {
  inputPerMillion: number;
  cachedInputPerMillion?: number;
  outputPerMillion: number;
}

export type ModelPricingTable = Record<string, ModelPricingEntry>;

function validPricingEntry(value: unknown): ModelPricingEntry | null {
  const entry = object(value);
  const inputPerMillion = number(entry.inputPerMillion);
  const outputPerMillion = number(entry.outputPerMillion);
  const cachedInputPerMillion = entry.cachedInputPerMillion === undefined ? undefined : number(entry.cachedInputPerMillion);
  if (inputPerMillion === null || outputPerMillion === null) return null;
  if (cachedInputPerMillion === null) return null;
  return {
    inputPerMillion,
    outputPerMillion,
    ...(cachedInputPerMillion !== undefined ? { cachedInputPerMillion } : {}),
  };
}

function resolvePricingTable(pricing?: ModelPricingTable): ModelPricingTable | undefined {
  if (pricing !== undefined) return pricing;
  const raw = process.env.EVAL_MODEL_PRICING_JSON;
  if (!raw || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as ModelPricingTable;
  } catch {
    return undefined;
  }
}

function matchRolePricing(
  table: ModelPricingTable | undefined,
  report: Entry,
  reviews: readonly unknown[],
  role: 'candidate' | 'judge' | 'simulator',
): ModelPricingEntry | null {
  if (!table) return null;
  const manifestRoles = object(object(report.manifest).roles);
  const roleInfo = object(manifestRoles[role]);
  const publicInfo = object(roleInfo.publicInfo);
  const candidates: string[] = [];
  if (typeof roleInfo.model === 'string' && roleInfo.model.trim()) candidates.push(roleInfo.model.trim());
  if (typeof publicInfo.configuredModel === 'string' && publicInfo.configuredModel.trim()) candidates.push(publicInfo.configuredModel.trim());
  if (role === 'judge') {
    const judgeModels = new Set<string>();
    for (const reviewItem of reviews) {
      const provenance = object(object(reviewItem).provenance);
      if (provenance.kind === 'llm-judge' && typeof provenance.judgeModel === 'string' && provenance.judgeModel.trim()) {
        judgeModels.add(provenance.judgeModel.trim());
      }
    }
    if (judgeModels.size === 1) candidates.push([...judgeModels][0]!);
  }
  candidates.push(role);
  for (const key of candidates) {
    if (!Object.hasOwn(table, key)) continue;
    const valid = validPricingEntry(table[key]);
    if (valid) return valid;
  }
  return null;
}

export function roleMetrics(input: unknown, reviews: readonly unknown[] = [], pricing?: ModelPricingTable) {
  const report = object(input), roles = { candidate: [] as Entry[], judge: [] as Entry[], simulator: [] as Entry[] };
  let candidateCalls = 0;
  for (const item of array(report.rows)) {
    const row = object(item), turns = Array.isArray(row.turns) ? row.turns : [row];
    for (const value of turns) {
      const turn = object(value);
      candidateCalls += array(turn.modelCalls).length;
      roles.candidate.push(...array(turn.modelUsage ?? turn.usage).map(object));
    }
    for (const value of array(row.roleInvocations)) {
      const invocation = object(value);
      if (invocation.role === 'judge' || invocation.role === 'simulator') roles[invocation.role].push({ ...object(invocation.usage), durationMs: invocation.durationMs, status: invocation.status });
    }
  }
  for (const reviewItem of reviews) {
    const review = object(reviewItem);
    for (const value of array(review.judgeInvocations)) {
      const invocation = object(value);
      roles.judge.push({
        inputTokens: invocation.inputTokens,
        outputTokens: invocation.outputTokens,
        totalTokens: invocation.totalTokens,
        cachedInputTokens: invocation.cachedInputTokens,
        cacheWriteTokens: invocation.cacheWriteTokens,
        cacheWrite30mTokens: invocation.cacheWrite30mTokens,
        cacheWrite12hTokens: invocation.cacheWrite12hTokens,
        durationMs: invocation.durationMs,
        status: invocation.status,
      });
    }
  }
  const pricingTable = resolvePricingTable(pricing);
  return Object.fromEntries((Object.entries(roles) as [('candidate' | 'judge' | 'simulator'), Entry[]][]).map(([role, entries]) => {
    const total = (field: string) => {
      const values = entries.map(entry => number(entry[field]));
      return { knownSum: values.reduce<number>((sum, value) => sum + (value ?? 0), 0), missingEntries: values.filter(value => value === null).length,
        total: entries.length > 0 && values.every(value => value !== null) ? values.reduce<number>((sum, value) => sum + value!, 0) : null };
    };
    const inputTokens = total('inputTokens');
    const outputTokens = total('outputTokens');
    const cachedInputTokens = total('cachedInputTokens');
    const cacheWriteTokens = total('cacheWriteTokens');
    const cacheWrite30mTokens = total('cacheWrite30mTokens');
    const cacheWrite12hTokens = total('cacheWrite12hTokens');
    const cachedValuesPresent = entries.length - cachedInputTokens.missingEntries;
    const cacheHitRate = entries.length > 0 && cachedValuesPresent > 0 && inputTokens.knownSum > 0
      ? Number((cachedInputTokens.knownSum / inputTokens.knownSum).toFixed(4))
      : null;
    const rolePricing = matchRolePricing(pricingTable, report, reviews, role);
    let monetaryCost: number | null = null;
    if (rolePricing && inputTokens.total !== null && outputTokens.total !== null) {
      const cached = Math.min(inputTokens.total, cachedInputTokens.knownSum);
      const uncached = Math.max(0, inputTokens.total - cached);
      const cachedRate = rolePricing.cachedInputPerMillion ?? rolePricing.inputPerMillion;
      const usd = (uncached * rolePricing.inputPerMillion + cached * cachedRate + outputTokens.total * rolePricing.outputPerMillion) / 1_000_000;
      monetaryCost = Number(usd.toFixed(6));
    }
    return [role, { boundaryCalls: role === 'candidate' ? candidateCalls : entries.length, usageEntries: entries.length,
      inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, cacheWrite30mTokens, cacheWrite12hTokens, cacheHitRate,
      durationMs: total('durationMs'),
      monetaryCost, limitation: 'Only recorded leaf usage is summed. Missing usage and unconfigured prices remain unknown; boundary calls are not provider leaf counts.' }];
  }));
}
