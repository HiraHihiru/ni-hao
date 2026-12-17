import { asNetworkError } from '../knowledge/http-fetcher.ts';
import {
  SafePublicQuery,
  TavilySearch,
  TinyFishSearchProvider,
  type PublicSearchProviderId,
} from '../knowledge/public-web.ts';

export interface SearchProbeInput {
  readonly provider: PublicSearchProviderId;
  readonly apiKeys: readonly string[];
  readonly query?: string;
}

export interface SearchProbeResult {
  readonly ok: boolean;
  readonly provider: PublicSearchProviderId;
  readonly keyCount: number;
  readonly resultCount?: number;
  readonly latencyMs: number;
  readonly code?: string;
  readonly httpStatus?: number;
  readonly message: string;
}

export type SearchProber = (input: SearchProbeInput) => Promise<SearchProbeResult>;

export async function probeSearchConnectivity(input: SearchProbeInput): Promise<SearchProbeResult> {
  const startedAt = Date.now();
  const safeQuery = SafePublicQuery.fromProposal('connectivity check', input.query?.trim() || 'OpenAI API', [], []);
  if (!safeQuery) {
    return {
      ok: false,
      provider: input.provider,
      keyCount: input.apiKeys.length,
      latencyMs: Math.max(0, Date.now() - startedAt),
      code: 'invalid-query',
      message: 'Connectivity check query was rejected by safety filter',
    };
  }
  const provider = input.provider === 'tinyfish'
    ? new TinyFishSearchProvider({ apiKeys: input.apiKeys })
    : new TavilySearch({ apiKeys: input.apiKeys });
  try {
    const candidates = await provider.searchCandidates(safeQuery, 3, Date.now() + 8_000);
    const latencyMs = Math.max(0, Date.now() - startedAt);
    return {
      ok: true,
      provider: input.provider,
      keyCount: input.apiKeys.length,
      resultCount: candidates.length,
      latencyMs,
      message: `Connected to ${input.provider} (${candidates.length} result${candidates.length === 1 ? '' : 's'})`,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const netErr = asNetworkError(error);
    return {
      ok: false,
      provider: input.provider,
      keyCount: input.apiKeys.length,
      latencyMs,
      code: netErr.code,
      ...(netErr.httpStatus !== undefined ? { httpStatus: netErr.httpStatus } : {}),
      message: netErr.message,
    };
  }
}
