type Entry = Record<string, unknown>;
const object = (value: unknown): Entry => value && typeof value === 'object' && !Array.isArray(value) ? value as Entry : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

export function roleMetrics(input: unknown, reviews: readonly unknown[] = []) {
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
        durationMs: invocation.durationMs,
        status: invocation.status,
      });
    }
  }
  return Object.fromEntries(Object.entries(roles).map(([role, entries]) => {
    const total = (field: string) => {
      const values = entries.map(entry => number(entry[field]));
      return { knownSum: values.reduce<number>((sum, value) => sum + (value ?? 0), 0), missingEntries: values.filter(value => value === null).length,
        total: entries.length > 0 && values.every(value => value !== null) ? values.reduce<number>((sum, value) => sum + value!, 0) : null };
    };
    return [role, { boundaryCalls: role === 'candidate' ? candidateCalls : entries.length, usageEntries: entries.length,
      inputTokens: total('inputTokens'), outputTokens: total('outputTokens'), durationMs: total('durationMs'),
      monetaryCost: null, limitation: 'Only recorded leaf usage is summed. Missing usage and unconfigured prices remain unknown; boundary calls are not provider leaf counts.' }];
  }));
}
