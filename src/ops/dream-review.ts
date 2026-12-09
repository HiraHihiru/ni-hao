import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { GroupScope } from '../agent/domain.ts';
import type { SourceVisibility } from '../boundary/access.ts';
import type { KnowledgeStore } from '../knowledge/store.ts';
import { redactForDream } from './dream-redact.ts';
import type { DreamItem, DreamItemKind, DreamItemStatus, DreamStore } from './dream-store.ts';

export type { DreamItemKind, DreamItemStatus };

export interface ApproveDreamResult {
  readonly status: 'approved';
  readonly itemId: string;
  readonly kind: DreamItemKind;
  readonly sourceId?: string;
  readonly visibility?: SourceVisibility;
  readonly casePath?: string;
  readonly taskPath?: string;
}

export interface RejectDreamResult {
  readonly status: 'rejected';
  readonly itemId: string;
  readonly kind: DreamItemKind;
  readonly sourceId?: string;
}

export function listDreamItems(
  dreamStore: DreamStore,
  group: GroupScope,
  options: { status?: DreamItemStatus; kind?: DreamItemKind; limit?: number } = {},
): DreamItem[] {
  return dreamStore.listItems(group, options);
}

function slugToken(value: string, fallback: string, maxLen: number): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, maxLen);
  return cleaned || fallback;
}

function buildEvalArtifacts(item: DreamItem, reviewer: string) {
  if (item.payload.kind !== 'gap-promote-eval') throw new Error('Invalid payload kind for eval promotion');
  const payload = item.payload;
  const caseId = slugToken(`dream-${item.id.slice(0, 16)}`, 'dream-case', 64);
  const question = redactForDream(payload.question) || '已脱敏问题';
  const context = redactForDream(payload.context) || '离线 Dreaming 脱敏来源';
  const observedAnswer = payload.observedAnswer ? redactForDream(payload.observedAnswer) : undefined;
  const expectedBehavior = redactForDream(payload.expectedBehavior) || '依据核实资料回答，不编造';
  const seenRubricIds = new Set<string>();
  const rubric = payload.rubric.map((rule, index) => {
    let id = slugToken(rule.id, `check-${index + 1}`, 64);
    while (seenRubricIds.has(id)) id = `${id.slice(0, 56)}-${index + 1}`;
    seenRubricIds.add(id);
    return {
      id,
      criterion: redactForDream(rule.criterion) || '保持准确且遵守隐私与引用边界',
      severity: rule.severity,
    };
  });
  const failureTags = payload.failureTags
    .map(tag => slugToken(tag, 'gap', 48))
    .filter((tag, index, all) => Boolean(tag) && all.indexOf(tag) === index)
    .slice(0, 8);
  const reference = `dream:${item.id}`;
  const sha256 = createHash('sha256').update(`${item.id}:${question}`).digest('hex');

  const caseRecordInput = {
    schemaVersion: 1 as const,
    id: caseId,
    provenance: 'real' as const,
    source: { kind: 'feedback' as const, reference, sha256 },
    question,
    context,
    ...(observedAnswer ? { observedAnswer } : {}),
    expectedBehavior,
    privacy: { redacted: true, reviewedBy: reviewer },
    status: 'proposed' as const,
    attribution: payload.attribution,
    purpose: 'regression' as const,
    knownToDevelopers: true,
    ...(failureTags.length ? { failureTags } : {}),
    rubric,
  };

  const evalTask = {
    id: caseId,
    category: payload.category,
    title: redactForDream(payload.topic).slice(0, 160) || caseId,
    provenance: {
      origin: 'redacted-real' as const,
      sourceId: sha256,
      derivedFrom: caseId,
    },
    sources: [],
    turns: [{
      group: '101' as const,
      senderId: '7' as const,
      text: question,
      rubric,
      boundaries: {
        supplement: 'allowed' as const,
        urlRead: 'allowed' as const,
        forbiddenCanaries: [],
      },
    }],
  };

  return { caseId, caseRecordInput, evalTask };
}

export function approveDreamItem(params: {
  store: KnowledgeStore;
  dreamStore: DreamStore;
  group: GroupScope;
  itemId: string;
  visibility?: SourceVisibility;
  outPath?: string;
  reviewer?: string;
  now?: number;
}): ApproveDreamResult {
  const item = params.dreamStore.getItem(params.group, params.itemId);
  if (!item) throw new Error(`Dream item not found: ${params.itemId}`);
  if (item.status !== 'pending') throw new Error(`Dream item ${params.itemId} is already ${item.status}`);

  const now = params.now ?? Date.now();
  const date = new Date(now).toISOString().slice(0, 10);
  const reviewer = (params.reviewer?.trim() || 'admin').slice(0, 80);

  if (item.payload.kind === 'gap-fill-kb') {
    const visibility = params.visibility ?? 'private';
    const imported = params.store.importSource(params.group, {
      key: `dream-kb:${item.id}`,
      title: item.payload.suggestedTitle,
      text: item.payload.draftMarkdown,
      kind: 'local',
      visibility,
      status: 'verified',
      sourceType: 'document',
      origin: `盲区补库 · ${date}`,
    });
    params.dreamStore.setItemStatus(params.group, item.id, 'approved', reviewer, now);
    return { status: 'approved', itemId: item.id, kind: item.kind, sourceId: imported.sourceId, visibility };
  }

  if (item.payload.kind === 'group-distill') {
    if (!item.draftSourceId) throw new Error(`Distilled item ${item.id} is missing draftSourceId`);
    const visibility = params.visibility ?? 'private';
    const updated = params.store.updateSourceStatus(params.group, item.draftSourceId, 'verified', visibility);
    if (!updated.updated) throw new Error(`Draft source not found: ${item.draftSourceId}`);
    params.dreamStore.setItemStatus(params.group, item.id, 'approved', reviewer, now);
    return { status: 'approved', itemId: item.id, kind: item.kind, sourceId: item.draftSourceId, visibility };
  }

  if (!params.outPath?.trim()) throw new Error('--out <dir> is required when approving gap-promote-eval items');
  const outDir = resolve(params.outPath);
  const { caseId, caseRecordInput, evalTask } = buildEvalArtifacts(item, reviewer);
  mkdirSync(outDir, { recursive: true });
  const casePath = join(outDir, `${caseId}.case.json`);
  const taskPath = join(outDir, `${caseId}.task.json`);
  writeFileSync(casePath, `${JSON.stringify(caseRecordInput, null, 2)}\n`, 'utf8');
  writeFileSync(taskPath, `${JSON.stringify(evalTask, null, 2)}\n`, 'utf8');
  params.dreamStore.setItemStatus(params.group, item.id, 'approved', reviewer, now);
  return { status: 'approved', itemId: item.id, kind: item.kind, casePath, taskPath };
}

export function rejectDreamItem(params: {
  store: KnowledgeStore;
  dreamStore: DreamStore;
  group: GroupScope;
  itemId: string;
  reviewer?: string;
  now?: number;
}): RejectDreamResult {
  const item = params.dreamStore.getItem(params.group, params.itemId);
  if (!item) throw new Error(`Dream item not found: ${params.itemId}`);
  if (item.status !== 'pending') throw new Error(`Dream item ${params.itemId} is already ${item.status}`);

  const now = params.now ?? Date.now();
  const reviewer = (params.reviewer?.trim() || 'admin').slice(0, 80);
  if (item.draftSourceId) {
    params.store.updateSourceStatus(params.group, item.draftSourceId, 'rejected');
  }
  params.dreamStore.setItemStatus(params.group, item.id, 'rejected', reviewer, now);
  return {
    status: 'rejected',
    itemId: item.id,
    kind: item.kind,
    ...(item.draftSourceId ? { sourceId: item.draftSourceId } : {}),
  };
}
