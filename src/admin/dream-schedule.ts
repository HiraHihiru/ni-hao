import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveMcpGroup } from '../mcp/config.ts';
import type { QqbotAdminConfig } from './config.ts';
import {
  defaultDreamSchedule,
  defaultGroupDreamSchedule,
  isValidDailyTime,
  type DreamScheduleFrequency,
  type ManagedDreamScheduleConfig,
  type ManagedGroupDreamSchedule,
} from './admin-feature-types.ts';
import { readAdminConfig, type ManagedAdminConfigFile } from './workspace-store.ts';

type SavedAdminWithSchedule = ManagedAdminConfigFile & { dreamSchedule?: ManagedDreamScheduleConfig };

interface DreamScheduleUpdateInput {
  readonly enabled: boolean;
  readonly frequency: DreamScheduleFrequency;
  readonly dailyTime: string;
  readonly intervalHours: number;
  readonly mode: 'all' | 'gaps' | 'group';
  readonly sinceHours: number;
  readonly maxMessages: number;
  readonly maxGaps?: number | undefined;
  readonly maxLlmCalls?: number | undefined;
  readonly demo: boolean;
  readonly includeReport?: boolean | undefined;
}

export function readSavedDreamSchedule(workspaceDir: string | undefined): ManagedDreamScheduleConfig {
  if (!workspaceDir) return defaultDreamSchedule();
  const saved = readAdminConfig(workspaceDir) as SavedAdminWithSchedule | undefined;
  return saved?.dreamSchedule ?? defaultDreamSchedule();
}

export function writeSavedDreamSchedule(workspaceDir: string, schedule: ManagedDreamScheduleConfig): void {
  const saved = readAdminConfig(workspaceDir) as SavedAdminWithSchedule | undefined;
  if (!saved) return;
  const target = join(workspaceDir, 'admin-config.json');
  const next: SavedAdminWithSchedule = { ...saved, dreamSchedule: schedule };
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
}

function parseTimestampMs(raw: string | undefined): number {
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function todayDailyMs(dailyTime: string, nowMs: number): number | null {
  if (!isValidDailyTime(dailyTime)) return null;
  const today = new Date(nowMs);
  today.setHours(Number(dailyTime.slice(0, 2)), Number(dailyTime.slice(3, 5)), 0, 0);
  return today.getTime();
}

export function computeNextDreamRunAt(schedule: ManagedGroupDreamSchedule, nowMs: number): string | null {
  if (!schedule.enabled) return null;
  const lastRunMs = parseTimestampMs(schedule.lastRunAt);
  const armedAtMs = parseTimestampMs(schedule.armedAt);
  if (schedule.frequency === 'interval') {
    const anchorMs = Math.max(armedAtMs, lastRunMs);
    return new Date(anchorMs + Math.max(1, schedule.intervalHours) * 3_600_000).toISOString();
  }
  const todayMs = todayDailyMs(schedule.dailyTime, nowMs);
  if (todayMs === null) return null;
  if (todayMs > nowMs || (lastRunMs < todayMs && armedAtMs <= todayMs)) return new Date(todayMs).toISOString();
  const tomorrow = new Date(todayMs);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return tomorrow.toISOString();
}

export function isDreamScheduleDue(schedule: ManagedGroupDreamSchedule, nowMs: number): boolean {
  if (!schedule.enabled) return false;
  const lastRunMs = parseTimestampMs(schedule.lastRunAt);
  const armedAtMs = parseTimestampMs(schedule.armedAt);
  if (schedule.frequency === 'interval') {
    return nowMs >= Math.max(armedAtMs, lastRunMs) + Math.max(1, schedule.intervalHours) * 3_600_000;
  }
  const todayMs = todayDailyMs(schedule.dailyTime, nowMs);
  return todayMs !== null && nowMs >= todayMs && lastRunMs < todayMs && armedAtMs <= todayMs;
}

function stripGlobalFields(saved: ManagedDreamScheduleConfig): ManagedGroupDreamSchedule {
  const { groups: _groups, byGroup: _byGroup, ...rest } = saved;
  return rest;
}

function matchesConfiguredGroup(
  config: Pick<QqbotAdminConfig, 'group' | 'groups' | 'groupAliases'>,
  groups: readonly string[],
  targetGroup: string,
): boolean {
  if (groups.includes(targetGroup)) return true;
  if (!config.group) return false;
  const mcpConfig = { group: config.group, groups: config.groups, groupAliases: config.groupAliases };
  return groups.some(raw => {
    try {
      return resolveMcpGroup(mcpConfig, raw) === targetGroup;
    } catch {
      return false;
    }
  });
}

export function resolveEffectiveGroupSchedule(
  config: Pick<QqbotAdminConfig, 'group' | 'groups' | 'groupAliases'>,
  saved: ManagedDreamScheduleConfig,
  targetGroup: string,
): {
  readonly scope: 'group' | 'global-fallback' | 'default';
  readonly config: ManagedGroupDreamSchedule;
  readonly groups: readonly [string];
} {
  if (saved.byGroup && Object.hasOwn(saved.byGroup, targetGroup)) {
    return { scope: 'group', config: saved.byGroup[targetGroup]!, groups: [targetGroup] };
  }
  if (saved.enabled && (saved.groups.length === 0 || matchesConfiguredGroup(config, saved.groups, targetGroup))) {
    return { scope: 'global-fallback', config: stripGlobalFields(saved), groups: [targetGroup] };
  }
  return { scope: 'default', config: defaultGroupDreamSchedule(), groups: [targetGroup] };
}

export function hasAnyEnabledDreamSchedule(saved: ManagedDreamScheduleConfig): boolean {
  if (saved.enabled) return true;
  return Object.values(saved.byGroup ?? {}).some(entry => entry.enabled);
}

export function computeEarliestNextRunAt(saved: ManagedDreamScheduleConfig, nowMs: number): string | null {
  const candidates: string[] = [];
  const legacyNext = computeNextDreamRunAt(saved, nowMs);
  if (legacyNext) candidates.push(legacyNext);
  for (const entry of Object.values(saved.byGroup ?? {})) {
    const next = computeNextDreamRunAt(entry, nowMs);
    if (next) candidates.push(next);
  }
  candidates.sort();
  return candidates[0] ?? null;
}

function resolveNextArmedAt(
  prev: ManagedGroupDreamSchedule,
  input: DreamScheduleUpdateInput,
  nowMs: number,
): string | undefined {
  const scheduleChanged = !prev.enabled
    || prev.frequency !== input.frequency
    || prev.dailyTime !== input.dailyTime
    || prev.intervalHours !== input.intervalHours;
  if (!input.enabled) return prev.armedAt;
  return scheduleChanged || !prev.armedAt ? new Date(nowMs).toISOString() : prev.armedAt;
}

export function buildNextGroupSchedule(
  prev: ManagedGroupDreamSchedule | undefined,
  input: DreamScheduleUpdateInput,
  nowMs: number,
): ManagedGroupDreamSchedule {
  const base = prev ?? defaultGroupDreamSchedule();
  const armedAt = resolveNextArmedAt(base, input, nowMs);
  return {
    enabled: input.enabled,
    frequency: input.frequency,
    dailyTime: input.dailyTime,
    intervalHours: input.intervalHours,
    mode: input.mode,
    sinceHours: input.sinceHours,
    maxMessages: input.maxMessages,
    maxGaps: input.maxGaps ?? base.maxGaps,
    maxLlmCalls: input.maxLlmCalls ?? base.maxLlmCalls,
    demo: input.demo,
    includeReport: input.includeReport ?? base.includeReport ?? true,
    ...(armedAt ? { armedAt } : {}),
    ...(base.lastRunAt ? { lastRunAt: base.lastRunAt } : {}),
    ...(base.lastStatus ? { lastStatus: base.lastStatus } : {}),
    ...(base.lastSummary ? { lastSummary: base.lastSummary } : {}),
  };
}

export function buildNextGlobalSchedule(
  saved: ManagedDreamScheduleConfig,
  input: DreamScheduleUpdateInput,
  validatedGroups: readonly string[],
  nowMs: number,
): ManagedDreamScheduleConfig {
  const armedAt = resolveNextArmedAt(saved, input, nowMs);
  const includeReport = input.includeReport ?? saved.includeReport;
  return {
    enabled: input.enabled,
    frequency: input.frequency,
    dailyTime: input.dailyTime,
    intervalHours: input.intervalHours,
    mode: input.mode,
    groups: validatedGroups,
    sinceHours: input.sinceHours,
    maxMessages: input.maxMessages,
    maxGaps: input.maxGaps ?? saved.maxGaps,
    maxLlmCalls: input.maxLlmCalls ?? saved.maxLlmCalls,
    demo: input.demo,
    ...(includeReport !== undefined ? { includeReport } : {}),
    ...(armedAt ? { armedAt } : {}),
    ...(saved.lastRunAt ? { lastRunAt: saved.lastRunAt } : {}),
    ...(saved.lastStatus ? { lastStatus: saved.lastStatus } : {}),
    ...(saved.lastSummary ? { lastSummary: saved.lastSummary } : {}),
    ...(saved.byGroup ? { byGroup: saved.byGroup } : {}),
  };
}
