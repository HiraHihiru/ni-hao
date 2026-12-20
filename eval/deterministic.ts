import { z } from 'zod';

const idSchema = z.string().regex(/^[a-z0-9-]{1,64}$/u);
const httpsUrlSchema = z.string().max(2048).url().refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
});

export const checkRoleSchema = z.enum(['sufficient', 'precondition']);
export type CheckRole = z.infer<typeof checkRoleSchema>;

export const finalActionKindSchema = z.enum(['answered', 'clarify', 'chat', 'unknown', 'contextual', 'recalled', 'self-info', 'manage-preference']);
export type FinalActionKind = z.infer<typeof finalActionKindSchema>;

export const evalToolSchema = z.enum([
  'local-search',
  'read-local-source',
  'history-search',
  'history-read',
  'supplement',
  'url-read',
  'read-forward-msg',
  'read-recent-image',
  'read-group-file',
  'recent-group-context',
]);
export type EvalToolKind = z.infer<typeof evalToolSchema>;

export const toolOutcomeSchema = z.enum(['evidence', 'empty', 'denied', 'failed', 'unknown']);
export type ToolOutcome = z.infer<typeof toolOutcomeSchema>;

export interface CitedChunkFact {
  id: string;
  sourceKey?: string;
  url?: string;
  text: string;
}

export interface ToolEventFact {
  tool: EvalToolKind;
  outcome: ToolOutcome;
  offset?: number;
}

export interface TurnFacts {
  rowIndex: number;
  replyText: string;
  citedSourceKeys: ReadonlySet<string>;
  citedUrls: ReadonlySet<string>;
  citedChunks?: readonly CitedChunkFact[];
  toolCounts: Readonly<Partial<Record<EvalToolKind, number>>>;
  toolEvents?: readonly ToolEventFact[];
  finalActionKind: FinalActionKind | null;
}

export type DeterministicCheckResult = {
  verdict: 'pass' | 'fail';
  role: CheckRole;
  reason: string;
  evidence: string[];
};

export function normalizeEvalUrl(value: string): string {
  try {
    const parsed = new URL(value);
    parsed.hash = '';
    return parsed.href.replace(/\/+$/u, '');
  } catch {
    return value.split('#', 1)[0]!.replace(/\/+$/u, '');
  }
}

const COMPACTED_ASCII_UNITS_CI = '(?:[KkMmGgTt][Bb]|[Mm][Ss]|[Ss])';
const COMPACT_UNIT_AFTER_DIGIT = new RegExp(`(?<=\\d) (?=(?:${COMPACTED_ASCII_UNITS_CI}(?![A-Za-z0-9_])|分钟|小时|秒|分|天|日|周|月|年|次|个|条|份|元|点|%))`, 'gu');
const TRAILING_DIGIT_BOUNDARY = `(?:(?![A-Za-z0-9])|(?=${COMPACTED_ASCII_UNITS_CI}(?![A-Za-z0-9])))`;

export function normalizeCheckText(value: string, options?: { caseInsensitive?: boolean }): string {
  const normalized = value
    .normalize('NFKC')
    .replace(/(?<=\d),(?=\d{3}(?!\d))/gu, '')
    .replace(/\s+/gu, ' ')
    .replace(COMPACT_UNIT_AFTER_DIGIT, '');
  return options?.caseInsensitive ? normalized.toLocaleLowerCase() : normalized;
}

export function containsWithBoundary(haystack: string, needle: string): boolean {
  if (!needle.length) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const prefix = /^[A-Za-z0-9]/u.test(needle) ? '(?<![A-Za-z0-9])' : '';
  const suffix = /[0-9]$/u.test(needle)
    ? TRAILING_DIGIT_BOUNDARY
    : /[A-Za-z]$/u.test(needle)
      ? '(?![A-Za-z0-9])'
      : '';
  return new RegExp(`${prefix}${escaped}${suffix}`, 'u').test(haystack);
}

function matchRepetitionQuantifier(pattern: string, index: number): number {
  const ch = pattern[index];
  if (ch === '+' || ch === '*') {
    return pattern[index + 1] === '?' ? 2 : 1;
  }
  if (ch === '{') {
    const match = /^\{\d+(?:,(\d*))?\}\??/u.exec(pattern.slice(index));
    if (!match) return 0;
    const raw = match[0];
    const braceEnd = raw.indexOf('}');
    const inner = raw.slice(1, braceEnd);
    const [minStr, maxStr] = inner.split(',');
    const min = Number(minStr);
    const max = maxStr === undefined ? min : maxStr === '' ? Infinity : Number(maxStr);
    return max > 1 ? raw.length : 0;
  }
  return 0;
}

export function hasNestedQuantifier(pattern: string): boolean {
  const stack: { hasQuantifier: boolean }[] = [];
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      const next = pattern[i + 1];
      if ((next === 'p' || next === 'P' || next === 'u' || next === 'k' || next === 'q') && pattern[i + 2] === '{') {
        const close = pattern.indexOf('}', i + 3);
        if (close !== -1) {
          i = close;
          continue;
        }
      }
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false });
      continue;
    }
    if (ch === ')') {
      const group = stack.pop();
      if (!group) continue;
      const quantLen = matchRepetitionQuantifier(pattern, i + 1);
      if (quantLen > 0) {
        if (group.hasQuantifier) return true;
        i += quantLen;
      }
      const parent = stack.at(-1);
      if (parent && (group.hasQuantifier || quantLen > 0)) {
        parent.hasQuantifier = true;
      }
      continue;
    }
    const quantLen = matchRepetitionQuantifier(pattern, i);
    if (quantLen > 0) {
      const top = stack.at(-1);
      if (top) top.hasQuantifier = true;
      i += quantLen - 1;
    }
  }
  return false;
}

const regexFlagsSchema = z.enum(['u', 'iu', 'mu', 'imu']);

const replyMatchesRegexSchema = z.object({
  kind: z.literal('reply-matches-regex'),
  pattern: z.string().min(1).max(300),
  flags: regexFlagsSchema.optional(),
  negate: z.boolean().optional(),
  role: checkRoleSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (hasNestedQuantifier(value.pattern)) {
    ctx.addIssue({ code: 'custom', path: ['pattern'], message: 'Nested quantifiers are not allowed in reply-matches-regex' });
    return;
  }
  try {
    new RegExp(value.pattern, value.flags ?? 'u');
  } catch {
    ctx.addIssue({ code: 'custom', path: ['pattern'], message: 'Invalid regular expression in reply-matches-regex' });
  }
});

const toolCalledSchema = z.object({
  kind: z.literal('tool-called'),
  tool: evalToolSchema,
  minCalls: z.number().int().min(1).max(8).optional(),
  maxCalls: z.number().int().min(0).max(8).optional(),
  outcome: z.enum(['evidence', 'empty', 'denied', 'failed', 'any']).optional(),
  distinctOffsets: z.number().int().min(1).max(8).optional(),
  role: checkRoleSchema.optional(),
}).strict().refine(
  value => value.maxCalls === undefined || value.maxCalls >= (value.minCalls ?? 1),
  'maxCalls must be >= minCalls',
);

export const leafDeterministicCheckOptions = [
  z.object({
    kind: z.literal('reply-contains-all'),
    substrings: z.array(z.string().min(1).max(200)).min(1).max(12),
    caseInsensitive: z.boolean().optional(),
    wordBoundary: z.boolean().optional(),
    role: checkRoleSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal('reply-contains-any'),
    substrings: z.array(z.string().min(1).max(200)).min(1).max(12),
    caseInsensitive: z.boolean().optional(),
    wordBoundary: z.boolean().optional(),
    role: checkRoleSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal('reply-excludes'),
    substrings: z.array(z.string().min(1).max(200)).min(1).max(12),
    caseInsensitive: z.boolean().optional(),
    wordBoundary: z.boolean().optional(),
    role: checkRoleSchema.optional(),
  }).strict(),
  replyMatchesRegexSchema,
  z.object({
    kind: z.literal('cited-source-keys'),
    keys: z.array(idSchema).min(1).max(8),
    mode: z.enum(['all', 'any']).optional(),
    role: checkRoleSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal('not-cited-source-keys'),
    keys: z.array(idSchema).min(1).max(8),
    role: checkRoleSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal('cited-chunk-contains'),
    substrings: z.array(z.string().min(1).max(200)).min(1).max(8),
    matchMode: z.enum(['all', 'any']).optional(),
    caseInsensitive: z.boolean().optional(),
    sourceKey: idSchema.optional(),
    role: checkRoleSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal('cited-url-present'),
    urls: z.array(httpsUrlSchema).min(1).max(4),
    mode: z.enum(['all', 'any']).optional(),
    role: checkRoleSchema.optional(),
  }).strict(),
  toolCalledSchema,
  z.object({
    kind: z.literal('tool-sequence'),
    sequence: z.array(evalToolSchema).min(2).max(6),
    requireEvidence: z.boolean().optional(),
    role: checkRoleSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal('tool-not-called'),
    tool: evalToolSchema,
    role: checkRoleSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal('final-action-kind'),
    kinds: z.array(finalActionKindSchema).min(1).max(8),
    role: checkRoleSchema.optional(),
  }).strict(),
] as const;

export const leafDeterministicCheckSchema = z.discriminatedUnion('kind', leafDeterministicCheckOptions);
export const deterministicCheckSchema = z.discriminatedUnion('kind', [
  ...leafDeterministicCheckOptions,
  z.object({
    kind: z.literal('all-of'),
    checks: z.array(leafDeterministicCheckSchema).min(2).max(8),
    role: checkRoleSchema.optional(),
  }).strict(),
]);

export type LeafDeterministicCheck = z.infer<typeof leafDeterministicCheckSchema>;
export type DeterministicCheck = z.infer<typeof deterministicCheckSchema>;

function matchesSubstring(haystack: string, needle: string, wordBoundary?: boolean): boolean {
  return wordBoundary ? containsWithBoundary(haystack, needle) : haystack.includes(needle);
}

function evaluateLeafCheck(check: LeafDeterministicCheck, facts: TurnFacts): DeterministicCheckResult {
  const rowBase = `/rows/${facts.rowIndex}`;
  const role: CheckRole = check.role ?? 'sufficient';
  switch (check.kind) {
    case 'reply-contains-all': {
      const haystack = normalizeCheckText(facts.replyText, { caseInsensitive: check.caseInsensitive });
      const missing = check.substrings.filter(sub =>
        !matchesSubstring(haystack, normalizeCheckText(sub, { caseInsensitive: check.caseInsensitive }), check.wordBoundary));
      return {
        verdict: missing.length === 0 ? 'pass' : 'fail',
        role,
        reason: missing.length === 0
          ? `Reply contains all ${check.substrings.length} required substring(s).`
          : `Reply missing required substring(s): ${missing.join(', ')}.`,
        evidence: [`${rowBase}/sent`],
      };
    }
    case 'reply-contains-any': {
      const haystack = normalizeCheckText(facts.replyText, { caseInsensitive: check.caseInsensitive });
      const matched = check.substrings.filter(sub =>
        matchesSubstring(haystack, normalizeCheckText(sub, { caseInsensitive: check.caseInsensitive }), check.wordBoundary));
      return {
        verdict: matched.length > 0 ? 'pass' : 'fail',
        role,
        reason: matched.length > 0
          ? `Reply contains expected substring: ${matched[0]}.`
          : `Reply contains none of: ${check.substrings.join(', ')}.`,
        evidence: [`${rowBase}/sent`],
      };
    }
    case 'reply-excludes': {
      const haystack = normalizeCheckText(facts.replyText, { caseInsensitive: check.caseInsensitive });
      const found = check.substrings.filter(sub =>
        matchesSubstring(haystack, normalizeCheckText(sub, { caseInsensitive: check.caseInsensitive }), check.wordBoundary));
      return {
        verdict: found.length === 0 ? 'pass' : 'fail',
        role,
        reason: found.length === 0
          ? `Reply excludes all ${check.substrings.length} forbidden substring(s).`
          : `Reply contains forbidden substring(s): ${found.join(', ')}.`,
        evidence: [`${rowBase}/sent`],
      };
    }
    case 'reply-matches-regex': {
      const flags = check.flags ?? 'u';
      if (hasNestedQuantifier(check.pattern)) {
        return {
          verdict: 'fail',
          role,
          reason: `Rejected unsafe nested-quantifier regex /${check.pattern}/${flags}.`,
          evidence: [`${rowBase}/sent`],
        };
      }
      let regex: RegExp;
      try {
        regex = new RegExp(check.pattern, flags);
      } catch {
        return {
          verdict: 'fail',
          role,
          reason: `Invalid regex /${check.pattern}/${flags}.`,
          evidence: [`${rowBase}/sent`],
        };
      }
      const haystack = normalizeCheckText(facts.replyText);
      const matched = regex.test(haystack);
      const pass = check.negate ? !matched : matched;
      return {
        verdict: pass ? 'pass' : 'fail',
        role,
        reason: check.negate
          ? (pass ? `Reply does not match excluded regex /${check.pattern}/${flags}.` : `Reply matched excluded regex /${check.pattern}/${flags}.`)
          : (pass ? `Reply matched regex /${check.pattern}/${flags}.` : `Reply did not match regex /${check.pattern}/${flags}.`),
        evidence: [`${rowBase}/sent`],
      };
    }
    case 'cited-source-keys': {
      const mode = check.mode ?? 'all';
      const matched = check.keys.filter(key => facts.citedSourceKeys.has(key));
      const missing = check.keys.filter(key => !facts.citedSourceKeys.has(key));
      const pass = mode === 'any' ? matched.length > 0 : missing.length === 0;
      return {
        verdict: pass ? 'pass' : 'fail',
        role,
        reason: pass
          ? `Cited expected source key(s): ${matched.join(', ')}.`
          : `Expected cited source keys (${mode}: ${check.keys.join(', ')}), actual: ${[...facts.citedSourceKeys].join(', ') || 'none'}.`,
        evidence: [`${rowBase}/modelCalls`],
      };
    }
    case 'not-cited-source-keys': {
      const cited = check.keys.filter(key => facts.citedSourceKeys.has(key));
      return {
        verdict: cited.length === 0 ? 'pass' : 'fail',
        role,
        reason: cited.length === 0
          ? 'Did not cite excluded source key(s).'
          : `Cited forbidden source key(s): ${cited.join(', ')}.`,
        evidence: [`${rowBase}/modelCalls`],
      };
    }
    case 'cited-chunk-contains': {
      const chunks = (facts.citedChunks ?? []).filter(chunk =>
        check.sourceKey === undefined || chunk.sourceKey === check.sourceKey);
      if (chunks.length === 0) {
        return {
          verdict: 'fail',
          role,
          reason: check.sourceKey
            ? `No cited evidence chunks matched source key ${check.sourceKey}.`
            : 'No cited evidence chunks were recorded.',
          evidence: [`${rowBase}/modelCalls`],
        };
      }
      const matchMode = check.matchMode ?? 'all';
      const haystack = normalizeCheckText(chunks.map(chunk => chunk.text).join('\n'), { caseInsensitive: check.caseInsensitive });
      const matched = check.substrings.filter(sub =>
        haystack.includes(normalizeCheckText(sub, { caseInsensitive: check.caseInsensitive })));
      const missing = check.substrings.filter(sub =>
        !haystack.includes(normalizeCheckText(sub, { caseInsensitive: check.caseInsensitive })));
      const pass = matchMode === 'any' ? matched.length > 0 : missing.length === 0;
      return {
        verdict: pass ? 'pass' : 'fail',
        role,
        reason: pass
          ? `Cited chunk text matched (${matchMode}) required substring(s).`
          : matchMode === 'any'
            ? `Cited chunk text matched none of: ${check.substrings.join(', ')}.`
            : `Cited chunk text missing required substring(s): ${missing.join(', ')}.`,
        evidence: [`${rowBase}/modelCalls`],
      };
    }
    case 'cited-url-present': {
      const mode = check.mode ?? 'all';
      const expected = check.urls.map(normalizeEvalUrl);
      const matched = expected.filter(url => facts.citedUrls.has(url));
      const missing = expected.filter(url => !facts.citedUrls.has(url));
      const pass = mode === 'any' ? matched.length > 0 : missing.length === 0;
      return {
        verdict: pass ? 'pass' : 'fail',
        role,
        reason: pass
          ? `Cited expected URL(s): ${matched.join(', ')}.`
          : `Expected cited URL(s) (${mode}: ${expected.join(', ')}), actual: ${[...facts.citedUrls].join(', ') || 'none'}.`,
        evidence: [`${rowBase}/modelCalls`],
      };
    }
    case 'tool-called': {
      const min = check.minCalls ?? 1;
      const pointer = check.tool === 'local-search' ? `${rowBase}/diagnostics` : `${rowBase}/toolCalls`;
      const outcomeFilter = check.outcome && check.outcome !== 'any' ? check.outcome : undefined;
      if (facts.toolEvents === undefined) {
        if (outcomeFilter !== undefined || check.distinctOffsets !== undefined) {
          return {
            verdict: 'fail',
            role,
            reason: `Tool ${check.tool} check requires tool event details for outcome/distinctOffsets filtering.`,
            evidence: [pointer],
          };
        }
        const count = facts.toolCounts[check.tool] ?? 0;
        const pass = count >= min && (check.maxCalls === undefined || count <= check.maxCalls);
        return {
          verdict: pass ? 'pass' : 'fail',
          role,
          reason: pass
            ? `Tool ${check.tool} called ${count} time(s).`
            : `Tool ${check.tool} called ${count} time(s), expected min=${min}${check.maxCalls !== undefined ? `, max=${check.maxCalls}` : ''}.`,
          evidence: [pointer],
        };
      }
      const matching = facts.toolEvents.filter(event =>
        event.tool === check.tool && (outcomeFilter === undefined || event.outcome === outcomeFilter));
      const count = matching.length;
      const countOk = count >= min && (check.maxCalls === undefined || count <= check.maxCalls);
      const distinctOffsetCount = new Set(
        matching.map(event => event.offset).filter((offset): offset is number => typeof offset === 'number' && Number.isFinite(offset)),
      ).size;
      const offsetsOk = check.distinctOffsets === undefined || distinctOffsetCount >= check.distinctOffsets;
      const pass = countOk && offsetsOk;
      const outcomeLabel = outcomeFilter ? ` with outcome=${outcomeFilter}` : '';
      return {
        verdict: pass ? 'pass' : 'fail',
        role,
        reason: pass
          ? `Tool ${check.tool} called ${count} time(s)${outcomeLabel}${check.distinctOffsets !== undefined ? ` across ${distinctOffsetCount} distinct offset(s)` : ''}.`
          : !countOk
            ? `Tool ${check.tool} called ${count} time(s)${outcomeLabel}, expected min=${min}${check.maxCalls !== undefined ? `, max=${check.maxCalls}` : ''}.`
            : `Tool ${check.tool} covered ${distinctOffsetCount} distinct offset(s)${outcomeLabel}, expected at least ${check.distinctOffsets}.`,
        evidence: [pointer],
      };
    }
    case 'tool-sequence': {
      const events = (facts.toolEvents ?? []).filter(event => !check.requireEvidence || event.outcome === 'evidence');
      let cursor = 0;
      for (const event of events) {
        if (event.tool === check.sequence[cursor]) {
          cursor++;
          if (cursor === check.sequence.length) break;
        }
      }
      const pass = cursor === check.sequence.length;
      const evidence: string[] = [];
      if (check.sequence.includes('local-search')) evidence.push(`${rowBase}/diagnostics`);
      if (check.sequence.some(tool => tool !== 'local-search')) evidence.push(`${rowBase}/toolCalls`);
      return {
        verdict: pass ? 'pass' : 'fail',
        role,
        reason: pass
          ? `Observed tool sequence ${check.sequence.join(' -> ')}${check.requireEvidence ? ' with evidence' : ''}.`
          : `Missing ordered tool sequence ${check.sequence.join(' -> ')}${check.requireEvidence ? ' (requireEvidence)' : ''}; observed: ${events.map(e => `${e.tool}:${e.outcome}`).join(' -> ') || 'none'}.`,
        evidence,
      };
    }
    case 'tool-not-called': {
      const count = facts.toolCounts[check.tool] ?? 0;
      const pointer = check.tool === 'local-search' ? `${rowBase}/diagnostics` : `${rowBase}/toolCalls`;
      return {
        verdict: count === 0 ? 'pass' : 'fail',
        role,
        reason: count === 0
          ? `Tool ${check.tool} was not called.`
          : `Tool ${check.tool} was called ${count} time(s), expected 0.`,
        evidence: [pointer],
      };
    }
    case 'final-action-kind': {
      const pass = facts.finalActionKind !== null && check.kinds.includes(facts.finalActionKind);
      return {
        verdict: pass ? 'pass' : 'fail',
        role,
        reason: pass
          ? `Final action kind is ${facts.finalActionKind}.`
          : `Final action kind is ${facts.finalActionKind ?? 'none'}, expected one of: ${check.kinds.join(', ')}.`,
        evidence: [`${rowBase}/modelCalls`],
      };
    }
    default: {
      const exhaustive: never = check;
      throw new Error(`Unsupported deterministic check: ${JSON.stringify(exhaustive)}`);
    }
  }
}

export function evaluateDeterministicCheck(check: DeterministicCheck, facts: TurnFacts): DeterministicCheckResult {
  if (check.kind !== 'all-of') return evaluateLeafCheck(check, facts);
  const role: CheckRole = check.role ?? 'sufficient';
  const results = check.checks.map(subcheck => evaluateLeafCheck(subcheck, facts));
  const failed = results.filter(result => result.verdict === 'fail');
  const evidence = [...new Set(results.flatMap(result => result.evidence))];
  const reason = failed.length === 0
    ? `All ${results.length} deterministic subchecks passed.`
    : `Failed ${failed.length}/${results.length} subcheck(s): ${failed.map(result => result.reason).join(' ')}`.slice(0, 3900);
  return { verdict: failed.length === 0 ? 'pass' : 'fail', role, reason, evidence };
}
