export type DreamScheduleFrequency = 'daily' | 'interval';

export interface ManagedGroupDreamSchedule {
  readonly enabled: boolean;
  readonly frequency: DreamScheduleFrequency;
  readonly dailyTime: string;
  readonly intervalHours: number;
  readonly mode: 'all' | 'gaps' | 'group';
  readonly sinceHours: number;
  readonly maxMessages: number;
  readonly maxGaps: number;
  readonly maxLlmCalls: number;
  readonly demo: boolean;
  readonly includeReport?: boolean;
  readonly armedAt?: string;
  readonly lastRunAt?: string;
  readonly lastStatus?: 'ok' | 'error' | 'skipped';
  readonly lastSummary?: string;
}

export interface ManagedDreamScheduleConfig extends ManagedGroupDreamSchedule {
  readonly groups: readonly string[];
  readonly byGroup?: Readonly<Record<string, ManagedGroupDreamSchedule>>;
}

export interface ManagedTracingConfig {
  readonly enabled: boolean;
  readonly endpoint: string;
}

const DEFAULT_TRACE_ENDPOINT = 'http://127.0.0.1:16006/v1/traces';

export function defaultGroupDreamSchedule(): ManagedGroupDreamSchedule {
  return {
    enabled: false,
    frequency: 'daily',
    dailyTime: '03:00',
    intervalHours: 24,
    mode: 'all',
    sinceHours: 24,
    maxMessages: 200,
    maxGaps: 100,
    maxLlmCalls: 4,
    demo: false,
    includeReport: true,
  };
}

export function defaultDreamSchedule(): ManagedDreamScheduleConfig {
  return {
    ...defaultGroupDreamSchedule(),
    groups: [],
    includeReport: false,
  };
}

export function defaultTracingConfig(): ManagedTracingConfig {
  return {
    enabled: false,
    endpoint: DEFAULT_TRACE_ENDPOINT,
  };
}

export function isValidDailyTime(value: string): boolean {
  if (value.length !== 5 || value.charCodeAt(2) !== 0x3a) return false;
  const h0 = value.charCodeAt(0) - 0x30;
  const h1 = value.charCodeAt(1) - 0x30;
  const m0 = value.charCodeAt(3) - 0x30;
  const m1 = value.charCodeAt(4) - 0x30;
  if (h0 < 0 || h0 > 9 || h1 < 0 || h1 > 9 || m0 < 0 || m0 > 9 || m1 < 0 || m1 > 9) {
    return false;
  }
  const hour = h0 * 10 + h1;
  const minute = m0 * 10 + m1;
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

export function assertLoopbackTraceEndpoint(raw: string): string {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('Trace endpoint must be a valid HTTP loopback URL');
  }
  if (
    url.protocol !== 'http:'
    || !['127.0.0.1', '[::1]'].includes(url.hostname)
    || !url.port
    || url.pathname !== '/v1/traces'
    || url.username
    || url.password
    || url.search
    || url.hash
    || url.href !== trimmed
  ) {
    throw new Error('Trace endpoint requires http://127.0.0.1:<port>/v1/traces or http://[::1]:<port>/v1/traces');
  }
  return trimmed;
}

export function derivePhoenixUiUrl(tracing?: ManagedTracingConfig): string | undefined {
  if (!tracing?.enabled || !tracing.endpoint) return undefined;
  try {
    const clean = assertLoopbackTraceEndpoint(tracing.endpoint);
    return new URL(clean).origin;
  } catch {
    return undefined;
  }
}
