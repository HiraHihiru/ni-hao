import { InvalidToolInputError, JSONParseError, NoSuchToolError, TypeValidationError } from 'ai';
import { z } from 'zod';
import type { FormatFailureDetail } from './model-failure.ts';

const SAFE_TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,40}$/u;
const SAFE_FIELD_RE = /^[a-zA-Z0-9_.\[\]-]{1,48}$/u;

export function safeToolName(name: string | undefined): string {
  return name && SAFE_TOOL_NAME_RE.test(name) ? name : 'unknown';
}

export function firstZodField(issues: readonly z.core.$ZodIssue[]): string | undefined {
  for (const issue of issues) {
    if (!issue.path.length) continue;
    const raw = issue.path.join('.');
    if (SAFE_FIELD_RE.test(raw)) return raw;
  }
  return undefined;
}

export function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string {
  const parts = issues.slice(0, 3).map(issue => {
    const path = issue.path.length ? issue.path.join('.') : 'input';
    const detail = issue.code === 'custom' && issue.message ? issue.message : issue.code;
    return `${path}: ${detail}`;
  });
  return (parts.join('; ') || 'schema mismatch').slice(0, 200);
}

export function describeInvalidHandles(
  ids: readonly string[],
  invalidIndices: readonly number[],
  turn: string,
  wrongKindHandles?: ReadonlySet<string>,
  wrongKindLabel = 'wrong-kind',
): string {
  const prefix = `${turn}/`;
  const hasWrongKind = Boolean(wrongKindHandles && invalidIndices.some(idx => wrongKindHandles.has(ids[idx] ?? '')));
  const hasBadPrefix = invalidIndices.some(idx => !ids[idx]?.startsWith(prefix));
  const label = invalidIndices.length === 1 ? 'index' : 'indices';
  const shown = invalidIndices.slice(0, 4).join(', ');
  const suffix = invalidIndices.length > 4 ? `, +${invalidIndices.length - 4}` : '';
  const reason = hasWrongKind
    ? hasBadPrefix
      ? `contains ${wrongKindLabel} handle(s), not valid here; missing/wrong turn prefix; expected "${prefix}"`
      : `contains ${wrongKindLabel} handle(s), not valid here`
    : hasBadPrefix
      ? `missing/wrong turn prefix; expected "${prefix}"`
      : 'not in current-turn list';
  return `at ${label} [${shown}${suffix}] (${reason})`;
}

export function classifyToolCallError(toolName: string | undefined, error: unknown): { message: string; failure: FormatFailureDetail } {
  const safeName = safeToolName(toolName);
  if (NoSuchToolError.isInstance(error)) {
    return {
      message: `Unknown tool "${safeName}". Call one of the declared tools.`,
      failure: { kind: 'format', code: 'invalid-action', tool: safeName, reason: 'unknown-tool' },
    };
  }
  if (InvalidToolInputError.isInstance(error)) {
    if (JSONParseError.isInstance(error.cause)) {
      return {
        message: `Malformed JSON arguments for "${safeName}".`,
        failure: { kind: 'format', code: 'invalid-action', tool: safeName, reason: 'malformed-json' },
      };
    }
    if (TypeValidationError.isInstance(error.cause) && error.cause.cause instanceof z.ZodError) {
      const field = firstZodField(error.cause.cause.issues);
      return {
        message: `Invalid arguments for "${safeName}": ${formatZodIssues(error.cause.cause.issues)}.`.slice(0, 240),
        failure: { kind: 'format', code: 'invalid-action', tool: safeName, reason: 'schema-invalid', ...(field ? { field } : {}) },
      };
    }
  }
  return {
    message: `Invalid tool call for "${safeName}". Check schema and required fields.`,
    failure: { kind: 'format', code: 'invalid-action', tool: safeName, reason: 'schema-invalid' },
  };
}
