import type { GroupScope } from '../agent/domain.ts';
import { configuredMcpGroups, resolveMcpGroup } from '../mcp/config.ts';
import { withWritableDreamStores, type QqbotMcpDeps } from '../mcp/shared.ts';
import { runDream } from '../ops/dream-engine.ts';
import {
  configuredDreamModelConfig,
  DemoDreamModel,
  OpenAIDreamModel,
  type DreamModel,
  type DreamModelConfig,
} from '../ops/dream-model.ts';
import type { ManagedDreamScheduleConfig, ManagedGroupDreamSchedule } from './admin-feature-types.ts';
import type { QqbotAdminConfig } from './config.ts';
import {
  computeEarliestNextRunAt,
  computeNextDreamRunAt,
  hasAnyEnabledDreamSchedule,
  isDreamScheduleDue,
  readSavedDreamSchedule,
  resolveEffectiveGroupSchedule,
  writeSavedDreamSchedule,
} from './dream-schedule.ts';
import type { MutableAdminState } from './routes-settings.ts';
import { createWindowsDpapiCipher, readEncryptedSecret, type SecretCipher } from './secret-store.ts';
import { readAdminConfig, type ModelProfileConfig } from './workspace-store.ts';

export type DreamModelSelection =
  | {
      readonly ok: true;
      readonly source: 'managed-dpapi' | 'env';
      readonly profileId?: string;
      readonly profileLabel: string;
      readonly modelConfig: DreamModelConfig;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface DreamModelSummary {
  readonly source: 'managed-dpapi' | 'env' | 'unconfigured';
  readonly profileId?: string;
  readonly profileLabel?: string;
  readonly model?: string;
}

export interface DreamScheduler {
  refresh(): void;
  stop(): void;
  status(group?: string): { running: boolean; nextRunAt: string | null };
  runTick(): Promise<boolean>;
  isRunning(): boolean;
}

type ReadyConfig = QqbotAdminConfig & { database: string; group: NonNullable<QqbotAdminConfig['group']> };

interface ScheduleOutcome {
  readonly lastRunAt: string;
  readonly lastStatus: 'ok' | 'error' | 'skipped';
  readonly lastSummary: string;
}

function pickValidDreamProfile(workspaceDir: string | undefined): ModelProfileConfig | undefined {
  if (!workspaceDir) return undefined;
  const saved = readAdminConfig(workspaceDir);
  if (!saved || saved.models.profiles.length === 0) return undefined;
  const dream = saved.models.dreamProfileId
    ? saved.models.profiles.find(p => p.id === saved.models.dreamProfileId)
    : undefined;
  const profile = dream ?? saved.models.profiles.find(p => p.id === saved.models.activeProfileId) ?? saved.models.profiles[0];
  if (!profile?.hasApiKey || !profile.model.trim()) return undefined;
  try {
    const parsed = new URL(profile.baseUrl);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? profile : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveDreamModelSelection(
  config: QqbotAdminConfig,
  env: NodeJS.ProcessEnv,
  cipher: SecretCipher,
): Promise<DreamModelSelection> {
  const profile = pickValidDreamProfile(config.workspaceDir);
  if (profile && config.workspaceDir) {
    const apiKey = await readEncryptedSecret(config.workspaceDir, `model-${profile.id}`, cipher);
    if (apiKey?.trim()) {
      return {
        ok: true, source: 'managed-dpapi', profileId: profile.id, profileLabel: profile.label,
        modelConfig: {
          apiKey: apiKey.trim(),
          model: profile.model.trim(),
          baseUrl: profile.baseUrl,
          ...(profile.reasoningEffort ? { reasoningEffort: profile.reasoningEffort } : {}),
          timeoutMs: Math.max(90_000, profile.timeoutMs ?? 90_000),
        },
      };
    }
  }
  try {
    return { ok: true, source: 'env', profileLabel: 'Environment', modelConfig: configuredDreamModelConfig(env) };
  } catch {
    return {
      ok: false,
      reason: '未检测到可用的 Dream / 主力模型 API Key；请在「设置 -> 模型方案」保存 API Key，或勾选 demo 模式试运行。',
    };
  }
}

export function inspectDreamModelSummary(config: QqbotAdminConfig, env: NodeJS.ProcessEnv): DreamModelSummary {
  const profile = pickValidDreamProfile(config.workspaceDir);
  if (profile) {
    return { source: 'managed-dpapi', profileId: profile.id, profileLabel: profile.label, model: profile.model.trim() };
  }
  try {
    return { source: 'env', profileLabel: 'Environment', model: configuredDreamModelConfig(env).model };
  } catch {
    return { source: 'unconfigured' };
  }
}

function resolveTargetGroups(config: ReadyConfig, schedule: ManagedDreamScheduleConfig): readonly GroupScope[] {
  const allowed = configuredMcpGroups({ group: config.group, groups: config.groups });
  if (!schedule.groups.length) return allowed;
  const selected = schedule.groups
    .map(raw => {
      try {
        return resolveMcpGroup({ group: config.group, groups: config.groups, groupAliases: config.groupAliases }, raw);
      } catch {
        return undefined;
      }
    })
    .filter((item): item is NonNullable<typeof item> => item !== undefined);
  return selected.length > 0 ? [...new Set(selected)] : allowed;
}

function updateGroupScheduleOutcome(
  workspaceDir: string,
  group: string,
  fallbackEntry: ManagedGroupDreamSchedule,
  outcome: ScheduleOutcome,
): void {
  const latest = readSavedDreamSchedule(workspaceDir);
  const base = latest.byGroup?.[group] ?? fallbackEntry;
  writeSavedDreamSchedule(workspaceDir, {
    ...latest,
    byGroup: {
      ...(latest.byGroup ?? {}),
      [group]: { ...base, ...outcome },
    },
  });
}

function updateGlobalScheduleOutcome(workspaceDir: string, outcome: ScheduleOutcome): void {
  const latest = readSavedDreamSchedule(workspaceDir);
  writeSavedDreamSchedule(workspaceDir, { ...latest, ...outcome });
}

async function resolveModelForSchedule(
  config: QqbotAdminConfig,
  schedule: ManagedGroupDreamSchedule,
  deps: QqbotMcpDeps,
  cipher: SecretCipher,
): Promise<{ readonly ok: true; readonly model: DreamModel } | { readonly ok: false; readonly reason: string }> {
  if (schedule.demo) return { ok: true, model: new DemoDreamModel() };
  if (deps.dreamModel) return { ok: true, model: deps.dreamModel };
  const selection = await resolveDreamModelSelection(config, deps.env ?? process.env, cipher);
  if (!selection.ok) return { ok: false, reason: selection.reason };
  return { ok: true, model: new OpenAIDreamModel(selection.modelConfig) };
}

async function runDreamBatch(params: {
  readonly database: string;
  readonly model: DreamModel;
  readonly groups: readonly GroupScope[];
  readonly schedule: ManagedGroupDreamSchedule;
  readonly includeReport: boolean;
  readonly nowFn: () => number;
  readonly readonlyPool?: QqbotMcpDeps['readonlyPool'];
}): Promise<{ totalMessages: number; totalGaps: number; totalCreated: number }> {
  let totalMessages = 0;
  let totalGaps = 0;
  let totalCreated = 0;
  await withWritableDreamStores(params.database, async (store, dreamStore) => {
    for (const grp of params.groups) {
      const report = await runDream({
        store, dreamStore, model: params.model, group: grp, mode: params.schedule.mode,
        sinceMs: params.schedule.sinceHours * 3_600_000, maxMessages: params.schedule.maxMessages,
        maxGaps: params.schedule.maxGaps, maxLlmCalls: params.schedule.maxLlmCalls,
        dryRun: false, useCursor: true, includeReport: params.includeReport, now: params.nowFn(),
      });
      totalMessages += report.messagesRead;
      totalGaps += report.gapsRead;
      totalCreated +=
        report.createdItems.fillKb
        + report.createdItems.promoteEval
        + report.createdItems.groupDistill
        + (report.createdItems.tagEnrich ?? 0);
    }
  }, params.readonlyPool);
  return { totalMessages, totalGaps, totalCreated };
}

async function executeGroupEntry(params: {
  readonly config: ReadyConfig;
  readonly workspaceDir: string;
  readonly group: GroupScope;
  readonly entry: ManagedGroupDreamSchedule;
  readonly deps: QqbotMcpDeps;
  readonly cipher: SecretCipher;
  readonly nowMs: number;
  readonly nowFn: () => number;
  readonly activeGroups: Set<string>;
}): Promise<boolean> {
  const { config, workspaceDir, group, entry, deps, cipher, nowMs, nowFn, activeGroups } = params;
  activeGroups.add(group);
  try {
    const resolved = await resolveModelForSchedule(config, entry, deps, cipher);
    if (!resolved.ok) {
      updateGroupScheduleOutcome(workspaceDir, group, entry, {
        lastRunAt: new Date(nowMs).toISOString(), lastStatus: 'skipped', lastSummary: resolved.reason,
      });
      return false;
    }
    const counts = await runDreamBatch({
      database: config.database, model: resolved.model, groups: [group],
      schedule: entry, includeReport: Boolean(entry.includeReport), nowFn, readonlyPool: deps.readonlyPool,
    });
    updateGroupScheduleOutcome(workspaceDir, group, entry, {
      lastRunAt: new Date(nowFn()).toISOString(), lastStatus: 'ok',
      lastSummary: `已扫描群 ${group}（消息 ${counts.totalMessages} 条、盲区 ${counts.totalGaps} 条），新增待审草稿 ${counts.totalCreated} 项`,
    });
    return true;
  } catch (error) {
    updateGroupScheduleOutcome(workspaceDir, group, entry, {
      lastRunAt: new Date(nowFn()).toISOString(), lastStatus: 'error',
      lastSummary: error instanceof Error ? error.message : 'Dream scheduler failed',
    });
    return false;
  } finally {
    activeGroups.delete(group);
  }
}

async function executeLegacyBatch(params: {
  readonly config: ReadyConfig;
  readonly workspaceDir: string;
  readonly saved: ManagedDreamScheduleConfig;
  readonly remaining: readonly GroupScope[];
  readonly deps: QqbotMcpDeps;
  readonly cipher: SecretCipher;
  readonly nowMs: number;
  readonly nowFn: () => number;
  readonly activeGroups: Set<string>;
}): Promise<boolean> {
  const { config, workspaceDir, saved, remaining, deps, cipher, nowMs, nowFn, activeGroups } = params;
  const remainingSet = new Set(remaining);
  const groups = resolveTargetGroups(config, saved).filter(grp => remainingSet.has(grp));
  if (groups.length === 0) return false;
  for (const grp of groups) activeGroups.add(grp);
  try {
    const resolved = await resolveModelForSchedule(config, saved, deps, cipher);
    if (!resolved.ok) {
      updateGlobalScheduleOutcome(workspaceDir, {
        lastRunAt: new Date(nowMs).toISOString(), lastStatus: 'skipped', lastSummary: resolved.reason,
      });
      return false;
    }
    const counts = await runDreamBatch({
      database: config.database, model: resolved.model, groups,
      schedule: saved, includeReport: Boolean(saved.includeReport), nowFn, readonlyPool: deps.readonlyPool,
    });
    updateGlobalScheduleOutcome(workspaceDir, {
      lastRunAt: new Date(nowFn()).toISOString(), lastStatus: 'ok',
      lastSummary: `已扫描 ${groups.length} 个群（消息 ${counts.totalMessages} 条、盲区 ${counts.totalGaps} 条），新增待审草稿 ${counts.totalCreated} 项`,
    });
    return true;
  } catch (error) {
    updateGlobalScheduleOutcome(workspaceDir, {
      lastRunAt: new Date(nowFn()).toISOString(), lastStatus: 'error',
      lastSummary: error instanceof Error ? error.message : 'Dream scheduler failed',
    });
    return false;
  } finally {
    for (const grp of groups) activeGroups.delete(grp);
  }
}

export function createDreamScheduler(options: {
  readonly state: MutableAdminState;
  readonly deps: QqbotMcpDeps;
  readonly cipher?: SecretCipher;
  readonly pollIntervalMs?: number;
}): DreamScheduler {
  const cipher = options.cipher ?? createWindowsDpapiCipher();
  const pollMs = Math.max(1000, options.pollIntervalMs ?? 30_000);
  const nowFn = () => (options.deps.now ? options.deps.now() : Date.now());
  let timer: ReturnType<typeof setInterval> | undefined;
  let activeRun = false;
  const activeGroups = new Set<string>();
  let stopped = false;

  async function runTick(): Promise<boolean> {
    if (stopped || activeRun) return false;
    const config = options.state.config;
    if (config.setupRequired || !config.database || !config.group || config.readonly || !config.workspaceDir) {
      return false;
    }
    const workspaceDir = config.workspaceDir;
    const saved = readSavedDreamSchedule(workspaceDir);
    const nowMs = nowFn();
    const readyConfig = config as ReadyConfig;
    const allowed = configuredMcpGroups({ group: readyConfig.group, groups: readyConfig.groups });
    const explicitGroups: Array<{ group: GroupScope; entry: ManagedGroupDreamSchedule }> = [];
    const remaining: GroupScope[] = [];
    for (const grp of allowed) {
      if (saved.byGroup && Object.hasOwn(saved.byGroup, grp)) {
        explicitGroups.push({ group: grp, entry: saved.byGroup[grp]! });
      } else {
        remaining.push(grp);
      }
    }
    const dueExplicit = explicitGroups.filter(item => isDreamScheduleDue(item.entry, nowMs));
    const legacyDue = remaining.length > 0 && isDreamScheduleDue(saved, nowMs);
    if (dueExplicit.length === 0 && !legacyDue) return false;

    activeRun = true;
    let anyRan = false;
    try {
      for (const item of dueExplicit) {
        const ok = await executeGroupEntry({
          config: readyConfig, workspaceDir, group: item.group, entry: item.entry,
          deps: options.deps, cipher, nowMs, nowFn, activeGroups,
        });
        if (ok) anyRan = true;
      }
      if (legacyDue) {
        const ok = await executeLegacyBatch({
          config: readyConfig, workspaceDir, saved, remaining,
          deps: options.deps, cipher, nowMs, nowFn, activeGroups,
        });
        if (ok) anyRan = true;
      }
      return anyRan;
    } finally {
      activeRun = false;
    }
  }

  function refresh(): void {
    if (stopped) return;
    const enabled = hasAnyEnabledDreamSchedule(readSavedDreamSchedule(options.state.config.workspaceDir));
    if (enabled && !timer) {
      timer = setInterval(() => {
        void runTick();
      }, pollMs);
      timer.unref();
    } else if (!enabled && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  function stop(): void {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  function status(group?: string): { running: boolean; nextRunAt: string | null } {
    const saved = readSavedDreamSchedule(options.state.config.workspaceDir);
    const nowMs = nowFn();
    if (group === undefined) {
      return { running: activeRun, nextRunAt: computeEarliestNextRunAt(saved, nowMs) };
    }
    const cfg = options.state.config;
    const effective = resolveEffectiveGroupSchedule(
      { group: cfg.group, groups: cfg.groups, groupAliases: cfg.groupAliases },
      saved,
      group,
    );
    return {
      running: activeGroups.has(group),
      nextRunAt: computeNextDreamRunAt(effective.config, nowMs),
    };
  }

  refresh();

  return { refresh, stop, status, runTick, isRunning: () => activeRun };
}
