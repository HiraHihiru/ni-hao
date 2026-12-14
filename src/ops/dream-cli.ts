import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { groupScope } from '../agent/domain.ts';
import { parseSourceVisibility } from '../boundary/access.ts';
import { KnowledgeStore } from '../knowledge/store.ts';
import { runDream, type DreamMode } from './dream-engine.ts';
import { configuredDreamModelConfig, DemoDreamModel, OpenAIDreamModel } from './dream-model.ts';
import { approveDreamItem, listDreamItems, rejectDreamItem } from './dream-review.ts';
import { DreamStore, type DreamItemKind, type DreamItemStatus } from './dream-store.ts';

function parsePositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) throw new Error(`${flag} must be a positive integer`);
  return num;
}

function parseDreamMode(raw: string | undefined): DreamMode | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'all' || raw === 'gaps' || raw === 'group') return raw;
  throw new Error('--mode must be all, gaps, or group');
}

function parseReviewStatus(raw: string | undefined): DreamItemStatus | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'pending' || raw === 'approved' || raw === 'rejected') return raw;
  throw new Error('--status must be pending, approved, or rejected');
}

function parseReviewKind(raw: string | undefined): DreamItemKind | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'gap-fill-kb' || raw === 'gap-promote-eval' || raw === 'group-distill' || raw === 'source-tag-enrich') return raw;
  throw new Error('--kind must be gap-fill-kb, gap-promote-eval, group-distill, or source-tag-enrich');
}

async function runDreamCommand(rest: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...rest],
    allowPositionals: true,
    strict: true,
    options: {
      db: { type: 'string' },
      group: { type: 'string' },
      mode: { type: 'string' },
      'since-hours': { type: 'string' },
      'max-messages': { type: 'string' },
      'max-gaps': { type: 'string' },
      'max-llm-calls': { type: 'string' },
      'dry-run': { type: 'boolean' },
      demo: { type: 'boolean' },
      'report-out': { type: 'string' },
    },
  });
  if (positionals.length > 0) throw new Error('dream accepts only flags');
  if (!values.db || !values.group) throw new Error('--db and --group are required');

  const group = groupScope(values.group);
  const filename = resolve(values.db);
  const mode = parseDreamMode(values.mode);
  const sinceHours = parsePositiveInt(values['since-hours'], '--since-hours');
  const maxMessages = parsePositiveInt(values['max-messages'], '--max-messages');
  const maxGaps = parsePositiveInt(values['max-gaps'], '--max-gaps');
  const maxLlmCalls = parsePositiveInt(values['max-llm-calls'], '--max-llm-calls');
  const model = values.demo ? new DemoDreamModel() : new OpenAIDreamModel(configuredDreamModelConfig(process.env));

  mkdirSync(dirname(filename), { recursive: true });
  const store = new KnowledgeStore(filename);
  const dreamStore = new DreamStore(filename);
  try {
    const report = await runDream({
      store,
      dreamStore,
      model,
      group,
      ...(mode ? { mode } : {}),
      ...(sinceHours !== undefined ? { sinceMs: sinceHours * 60 * 60 * 1000 } : {}),
      ...(maxMessages !== undefined ? { maxMessages } : {}),
      ...(maxGaps !== undefined ? { maxGaps } : {}),
      ...(maxLlmCalls !== undefined ? { maxLlmCalls } : {}),
      dryRun: Boolean(values['dry-run']),
      ...(values['report-out'] ? { reportOut: values['report-out'] } : {}),
    });
    console.log(JSON.stringify({ ...report, modelMode: values.demo ? 'synthetic-offline-demo' : 'live-dream-model' }));
  } finally {
    dreamStore.close();
    store.close();
  }
}

async function runDreamReviewCommand(rest: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...rest],
    allowPositionals: true,
    strict: true,
    options: {
      db: { type: 'string' },
      group: { type: 'string' },
      status: { type: 'string' },
      kind: { type: 'string' },
      limit: { type: 'string' },
      id: { type: 'string' },
      visibility: { type: 'string' },
      out: { type: 'string' },
      reviewer: { type: 'string' },
    },
  });
  const action = positionals[0];
  if (!action || positionals.length !== 1 || !['list', 'approve', 'reject'].includes(action)) {
    throw new Error('dream-review requires one subcommand: list, approve, or reject');
  }
  if (!values.db || !values.group) throw new Error('--db and --group are required');

  const group = groupScope(values.group);
  const filename = resolve(values.db);
  mkdirSync(dirname(filename), { recursive: true });
  const store = new KnowledgeStore(filename);
  const dreamStore = new DreamStore(filename);
  try {
    if (action === 'list') {
      const items = listDreamItems(dreamStore, group, {
        ...(values.status ? { status: parseReviewStatus(values.status) } : {}),
        ...(values.kind ? { kind: parseReviewKind(values.kind) } : {}),
        ...(values.limit ? { limit: parsePositiveInt(values.limit, '--limit') } : {}),
      });
      console.log(JSON.stringify({ group, count: items.length, items }));
      return;
    }
    if (!values.id?.trim()) throw new Error('--id is required for approve or reject');
    if (action === 'approve') {
      const result = approveDreamItem({
        store,
        dreamStore,
        group,
        itemId: values.id.trim(),
        ...(values.visibility !== undefined ? { visibility: parseSourceVisibility(values.visibility) } : {}),
        ...(values.out ? { outPath: values.out } : {}),
        ...(values.reviewer ? { reviewer: values.reviewer } : {}),
      });
      console.log(JSON.stringify(result));
      return;
    }
    const result = rejectDreamItem({
      store,
      dreamStore,
      group,
      itemId: values.id.trim(),
      ...(values.reviewer ? { reviewer: values.reviewer } : {}),
    });
    console.log(JSON.stringify(result));
  } finally {
    dreamStore.close();
    store.close();
  }
}

export async function runDreamCli(args: readonly string[]): Promise<void> {
  const [command, ...rest] = args;
  if (command === 'dream') {
    await runDreamCommand(rest);
    return;
  }
  if (command === 'dream-review') {
    await runDreamReviewCommand(rest);
    return;
  }
  throw new Error('Unknown dream command');
}
