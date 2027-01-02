import { OpenAIModel } from '../model/model.ts';
import { ModelFailureError } from '../model/model-failure.ts';
import { safeErrorMessage } from '../mcp/shared.ts';
import { HttpError } from './http-utils.ts';
import { createPinnedHttpsFetch } from './probe-transport.ts';
import { assertProbeTargetPublic, type DnsLookupFn, type ResolvedProbeAddress } from './workspace-store-helpers.ts';

export type ModelProbeCode =
  | 'ok'
  | 'auth-failed'
  | 'model-not-found'
  | 'rate-limited'
  | 'tool-mode-unsupported'
  | 'timeout'
  | 'network'
  | 'error';

export interface ModelProbeInput {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly toolMode?: 'native' | 'json';
  readonly reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  readonly maxOutputTokens?: number;
  readonly timeoutMs?: number;
}

export interface ModelProbeResult {
  readonly reachable: boolean;
  readonly latencyMs: number;
  readonly provider: string;
  readonly httpStatus?: number;
  readonly code: ModelProbeCode;
  readonly message: string;
  readonly suggestion?: string;
}

export type ModelProber = (input: ModelProbeInput) => Promise<ModelProbeResult>;

export interface ModelProbeDeps {
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
  readonly lookup?: DnsLookupFn;
}

function classifyFailureError(
  error: ModelFailureError,
  provider: string,
  latencyMs: number,
): ModelProbeResult {
  const { failure } = error;
  if (failure.kind === 'request' && failure.code === 'http') {
    const { httpStatus, errorType, errorParam } = failure;
    if (httpStatus === 401 || httpStatus === 403 || errorType === 'authentication_error' || errorType === 'permission_error') {
      return {
        reachable: false,
        latencyMs,
        provider,
        httpStatus,
        code: 'auth-failed',
        message: 'API Key authentication failed or access denied',
        suggestion: 'Check API Key and account permissions.',
      };
    }
    if (httpStatus === 404 || errorType === 'not_found_error') {
      return {
        reachable: false,
        latencyMs,
        provider,
        httpStatus,
        code: 'model-not-found',
        message: 'Model or endpoint was not found',
        suggestion: 'Verify Base URL and Model ID.',
      };
    }
    if (httpStatus === 429 || errorType === 'rate_limit_error' || errorType === 'insufficient_quota') {
      return {
        reachable: false,
        latencyMs,
        provider,
        httpStatus,
        code: 'rate-limited',
        message: 'Rate limit or quota exceeded',
        suggestion: 'Wait and retry or check account quota.',
      };
    }
    if (httpStatus === 400 && (errorParam === 'tools' || errorParam === 'tool_choice')) {
      return {
        reachable: false,
        latencyMs,
        provider,
        httpStatus,
        code: 'tool-mode-unsupported',
        message: 'Endpoint rejected native tool calling parameters',
        suggestion: 'Switch toolMode to json.',
      };
    }
    return {
      reachable: false,
      latencyMs,
      provider,
      httpStatus,
      code: 'error',
      message: `Model endpoint returned HTTP ${httpStatus}`,
    };
  }
  if (failure.kind === 'request' && failure.code === 'timeout') {
    return {
      reachable: false,
      latencyMs,
      provider,
      code: 'timeout',
      message: 'Model probe timed out',
      suggestion: 'Increase timeoutMs or check network connectivity.',
    };
  }
  if (failure.kind === 'request' && (failure.code === 'authorization' || failure.code === 'usage-limit')) {
    return {
      reachable: false,
      latencyMs,
      provider,
      code: failure.code === 'authorization' ? 'auth-failed' : 'rate-limited',
      message: failure.code === 'authorization' ? 'Model authorization failed' : 'Model usage limit reached',
    };
  }
  if (failure.kind === 'request' && (failure.code === 'network' || failure.code === 'stream' || failure.code === 'connection-busy')) {
    return {
      reachable: false,
      latencyMs,
      provider,
      code: 'network',
      message: 'Network or stream error reaching model endpoint',
      suggestion: 'Check Base URL and outbound HTTPS connectivity.',
    };
  }
  if (failure.kind === 'format') {
    return {
      reachable: true,
      latencyMs,
      provider,
      code: 'tool-mode-unsupported',
      message: 'Model responded but output did not match structured schema',
      suggestion: 'Try switching toolMode between native and json.',
    };
  }
  return {
    reachable: false,
    latencyMs,
    provider,
    code: 'error',
    message: 'Model probe failed',
  };
}

export async function probeModelConnectivity(
  input: ModelProbeInput,
  deps: ModelProbeDeps = {},
): Promise<ModelProbeResult> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const timeoutMs = input.timeoutMs ?? 15_000;
  const maxOutputTokens = Math.max(256, Math.min(input.maxOutputTokens ?? 256, 32_768));

  let pinnedAddresses: readonly ResolvedProbeAddress[];
  try {
    pinnedAddresses = await assertProbeTargetPublic(input.baseUrl, 'baseUrl', { lookup: deps.lookup });
  } catch (error) {
    throw new HttpError(400, 'VALIDATION_ERROR', safeErrorMessage(error));
  }

  const transportFetch = deps.fetch
    ?? (pinnedAddresses.length > 0
      ? createPinnedHttpsFetch(new URL(input.baseUrl).hostname, pinnedAddresses)
      : undefined);

  let provider = 'openai';
  try {
    const model = new OpenAIModel(
      {
        baseUrl: input.baseUrl,
        model: input.model,
        apiKey: input.apiKey,
        toolMode: input.toolMode ?? 'native',
        reasoningEffort: input.reasoningEffort ?? 'low',
        maxOutputTokens,
        timeoutMs,
      },
      transportFetch,
    );
    provider = model.publicInfo.provider;
    await model.act(
      'ping',
      [{ id: 'probe:1', title: 'probe', locator: 'probe', text: 'Reply with a brief chat message.', kind: 'local' }],
      1,
      { toolPolicy: { publicWeb: 'forbidden' }, toolsUsed: [] },
    );
    return {
      reachable: true,
      latencyMs: Math.max(0, now() - startedAt),
      provider,
      code: 'ok',
      message: 'Model connectivity verified',
    };
  } catch (error) {
    const latencyMs = Math.max(0, now() - startedAt);
    if (error instanceof ModelFailureError) {
      return classifyFailureError(error, provider, latencyMs);
    }
    return {
      reachable: false,
      latencyMs,
      provider,
      code: 'error',
      message: safeErrorMessage(error),
    };
  }
}
