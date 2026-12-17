import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configuredMcpGroups, resolveMcpGroup } from '../mcp/config.ts';
import { withWritableDreamStores, type QqbotMcpDeps } from '../mcp/shared.ts';
import { runDream } from '../ops/dream-engine.ts';
import {
  configuredDreamModelConfig,
  DemoDreamModel,
  OpenAIDreamModel,
  type DreamModelConfig,
} from '../ops/dream-model.ts';
import {
  defaultDreamSchedule,
  isValidDailyTime,
  type ManagedDreamScheduleConfig,
} from './admin-feature-types.ts';
import type { QqbotAdminConfig } from './config.ts';
import type { MutableAdminState } from './routes-settings.ts';
import { createWindowsDpapiCipher, readEncryptedSecret, type SecretCipher } from './secret-store.ts';
import { readAdminConfig, type ManagedAdminConfigFile, type ModelProfileConfig } from './workspace-store.ts';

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
  status(): { running: boolean; nextRunAt: string | null };
  runTick(): Promise<boolean>;
  isRunning(): boolean;
}

type SavedAdminWithSchedule = ManagedAdminConfigFile & { dreamSchedule?: ManagedDreamScheduleConfig };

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

export function computeNextDreamRunAt(schedule: ManagedDreamScheduleConfig, nowMs: number): string | null {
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

function isDreamScheduleDue(schedule: ManagedDreamScheduleConfig, nowMs: number): boolean {
  if (!schedule.enabled) return false;
  const lastRunMs = parseTimestampMs(schedule.lastRunAt);
  const armedAtMs = parseTimestampMs(schedule.armedAt);
  if (schedule.frequency === 'interval') {
    return nowMs >= Math.max(armedAtMs, lastRunMs) + Math.max(1, schedule.intervalHours) * 3_600_000;
  }
  const todayMs = todayDailyMs(schedule.dailyTime, nowMs);
  return todayMs !== null && nowMs >= todayMs && lastRunMs < todayMs && armedAtMs <= todayMs;
}

function resolveTargetGroups(
  config: QqbotAdminConfig & { database: string; group: NonNullable<QqbotAdminConfig['group']> },
  schedule: ManagedDreamScheduleConfig,
) {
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

async function executeDreamTick(params: {
  readonly config: QqbotAdminConfig;
  readonly workspaceDir: string;
  readonly schedule: ManagedDreamScheduleConfig;
  readonly deps: QqbotMcpDeps;
  readonly cipher: SecretCipher;
  readonly nowMs: number;
  readonly nowFn: () => number;
}): Promise<boolean> {
  const { config, workspaceDir, schedule, deps, cipher, nowMs, nowFn } = params;
  try {
    let model;
    if (schedule.demo) {
      model = new DemoDreamModel();
    } else if (deps.dreamModel) {
      model = deps.dreamModel;
    } else {
      const selection = await resolveDreamModelSelection(config, deps.env ?? process.env, cipher);
      if (!selection.ok) {
        writeSavedDreamSchedule(workspaceDir, {
          ...schedule, lastRunAt: new Date(nowMs).toISOString(), lastStatus: 'skipped', lastSummary: selection.reason,
        });
        return false;
      }
      model = new OpenAIDreamModel(selection.modelConfig);
    }

    const readyConfig = config as QqbotAdminConfig & { database: string; group: NonNullable<QqbotAdminConfig['group']> };
    const groups = resolveTargetGroups(readyConfig, schedule);
    let totalMessages = 0;
    let totalGaps = 0;
    let totalCreated = 0;

    await withWritableDreamStores(readyConfig.database, async (store, dreamStore) => {
      for (const grp of groups) {
        const report = await runDream({
          store, dreamStore, model, group: grp, mode: schedule.mode,
          sinceMs: schedule.sinceHours * 3_600_000, maxMessages: schedule.maxMessages,
          maxGaps: schedule.maxGaps, maxLlmCalls: schedule.maxLlmCalls,
          dryRun: false, useCursor: true, includeReport: false, now: nowFn(),
        });
        totalMessages += report.messagesRead;
        totalGaps += report.gapsRead;
        totalCreated +=
          report.createdItems.fillKb
          + report.createdItems.promoteEval
          + report.createdItems.groupDistill
          + (report.createdItems.tagEnrich ?? 0);
      }
    });

    writeSavedDreamSchedule(workspaceDir, {
      ...schedule, lastRunAt: new Date(nowFn()).toISOString(), lastStatus: 'ok',
      lastSummary: `已扫描 ${groups.length} 个群（消息 ${totalMessages} 条、盲区 ${totalGaps} 条），新增待审草稿 ${totalCreated} 项`,
    });
    return true;
  } catch (error) {
    writeSavedDreamSchedule(workspaceDir, {
      ...schedule, lastRunAt: new Date(nowFn()).toISOString(), lastStatus: 'error',
      lastSummary: error instanceof Error ? error.message : 'Dream scheduler failed',
    });
    return false;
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
  let stopped = false;

  async function runTick(): Promise<boolean> {
    if (stopped || activeRun) return false;
    const config = options.state.config;
    if (config.setupRequired || !config.database || !config.group || config.readonly || !config.workspaceDir) {
      return false;
    }
    const workspaceDir = config.workspaceDir;
    const schedule = readSavedDreamSchedule(workspaceDir);
    const nowMs = nowFn();
    if (!isDreamScheduleDue(schedule, nowMs)) return false;

    activeRun = true;
    try {
      return await executeDreamTick({ config, workspaceDir, schedule, deps: options.deps, cipher, nowMs, nowFn });
    } finally {
      activeRun = false;
    }
  }

  function refresh(): void {
    if (stopped) return;
    const enabled = readSavedDreamSchedule(options.state.config.workspaceDir).enabled;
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

  function status(): { running: boolean; nextRunAt: string | null } {
    const schedule = readSavedDreamSchedule(options.state.config.workspaceDir);
    return {
      running: activeRun,
      nextRunAt: computeNextDreamRunAt(schedule, nowFn()),
    };
  }

  refresh();

  return {
    refresh,
    stop,
    status,
    runTick,
    isRunning: () => activeRun,
  };
}
