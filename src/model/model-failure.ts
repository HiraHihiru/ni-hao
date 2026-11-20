import type { PageReadFailure, PublicWebErrorCode } from '../knowledge/public-web.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';

export type FormatFailureDetail =
  | { kind: 'format'; code: 'invalid-json' | 'invalid-action' | 'no-output' | 'output-limit' };

export type SupplementFailureDetail = {
  kind: 'supplement';
  phase: 'search' | 'page';
  code: PublicWebErrorCode;
  httpStatus?: number;
};

export type FailureDetail =
  | FormatFailureDetail
  | SupplementFailureDetail
  | { kind: 'request'; code: 'http'; httpStatus: number }
  | { kind: 'request'; code: 'timeout' | 'request-failed' | 'authorization' | 'usage-limit' | 'connection-busy' | 'network' | 'stream' }
  | { kind: 'internal'; code: 'unexpected' }
  | { kind: 'cancelled'; code: 'cancelled' };

export const FAILURE_JSON_LIMIT = 256;

const formatCodes = new Set(['invalid-json', 'invalid-action', 'no-output', 'output-limit']);
const supplementCodes = new Set<SupplementFailureDetail['code']>(['denied', 'dependency-unavailable', 'challenge', 'http-status', 'invalid-response', 'network', 'timeout', 'too-large', 'unsupported-content-type']);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function publicHttpStatus(code: string, value: unknown): number | undefined {
  return (code === 'http-status' || code === 'challenge') && typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

export function sanitizePageFailures(value: unknown): readonly PageReadFailure[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > SEARCH_BUDGET.pagesPerSearch) return undefined;
  const failures: PageReadFailure[] = [];
  for (const failure of value) {
    if (!record(failure) || typeof failure.candidate !== 'number' || !Number.isInteger(failure.candidate) ||
        failure.candidate <= (failures.at(-1)?.candidate ?? 0) || failure.candidate > SEARCH_BUDGET.pagesPerSearch) return undefined;
    const code = failure.code as PageReadFailure['code'];
    if (code !== 'no-readable-text' && !supplementCodes.has(code)) return undefined;
    const httpStatus = publicHttpStatus(code, failure.httpStatus);
    failures.push({ candidate: failure.candidate, code, ...(httpStatus === undefined ? {} : { httpStatus }) });
  }
  return failures;
}

export function sanitizeFailure(value: unknown): FailureDetail | undefined {
  if (!record(value) || typeof value.code !== 'string') return undefined;
  let failure: FailureDetail | undefined;
  if (value.kind === 'format' && formatCodes.has(value.code)) failure = { kind: 'format', code: value.code as FormatFailureDetail['code'] };
  else if (value.kind === 'supplement' && (value.phase === 'search' || value.phase === 'page') && supplementCodes.has(value.code as SupplementFailureDetail['code'])) {
    const httpStatus = publicHttpStatus(value.code, value.httpStatus);
    failure = { kind: 'supplement', phase: value.phase, code: value.code as SupplementFailureDetail['code'], ...(httpStatus === undefined ? {} : { httpStatus }) };
  } else if (value.kind === 'request' && value.code === 'http') {
    if (Number.isSafeInteger(value.httpStatus) && (value.httpStatus as number) >= 400 && (value.httpStatus as number) <= 599) {
      failure = { kind: 'request', code: 'http', httpStatus: value.httpStatus as number };
    }
  } else if (value.kind === 'request' && (value.code === 'timeout' || value.code === 'request-failed' || value.code === 'authorization' || value.code === 'usage-limit' || value.code === 'connection-busy' || value.code === 'network' || value.code === 'stream')) {
    failure = { kind: 'request', code: value.code };
  } else if (value.kind === 'internal' && value.code === 'unexpected') failure = { kind: 'internal', code: 'unexpected' };
  else if (value.kind === 'cancelled' && value.code === 'cancelled') failure = { kind: 'cancelled', code: 'cancelled' };
  return failure && JSON.stringify(failure).length <= FAILURE_JSON_LIMIT ? failure : undefined;
}

export function failureJson(value: unknown): string | null {
  const failure = sanitizeFailure(value);
  return failure ? JSON.stringify(failure) : null;
}

export function parseFailureJson(value: unknown): FailureDetail | undefined {
  if (typeof value !== 'string' || value.length > FAILURE_JSON_LIMIT) return undefined;
  try { return sanitizeFailure(JSON.parse(value)); }
  catch { return undefined; }
}

export function failureReply(failure: FailureDetail): string {
  if (failure.kind === 'supplement') {
    if (failure.phase === 'page') return '公开搜索找到了结果，但无法读取原网页，现有证据不足以回答。';
    return failure.code === 'timeout' ? '公开检索超时，请稍后重试。' : '公开检索服务暂时不可用，请稍后重试。';
  }
  if (failure.kind === 'format') return failure.code === 'output-limit' ? '模型输出超过长度限制，本次未能完成，请稍后重试。' : '模型输出格式无效，本次未能完成，请稍后重试。';
  if (failure.kind === 'cancelled') return '本次处理已取消。';
  if (failure.kind === 'internal') return '本次处理失败，请稍后重试。';
  if (failure.code === 'timeout') return '模型请求超时，请稍后重试。';
  if (failure.code === 'http') return failure.httpStatus === 429 ? '模型请求受限，请稍后重试。' : failure.httpStatus === 401 || failure.httpStatus === 403 ? '模型授权不可用，请检查连接权限后重试。' : '模型请求失败，请稍后重试。';
  if (failure.code === 'authorization') return '模型授权不可用，请检查连接权限后重试。';
  if (failure.code === 'usage-limit') return '模型订阅用量已达限制，请稍后重试。';
  if (failure.code === 'connection-busy') return '模型连接暂时忙碌，请稍后重试。';
  if (failure.code === 'network' || failure.code === 'stream') return '模型连接或响应传输未完成，请稍后重试。';
  return '模型请求未完成，请稍后重试。';
}

export class ModelFailureError extends Error {
  readonly failure: FailureDetail;

  constructor(failure: FailureDetail) {
    super('Model failure');
    this.name = 'ModelFailureError';
    this.failure = sanitizeFailure(failure) ?? { kind: 'internal', code: 'unexpected' };
  }
}

