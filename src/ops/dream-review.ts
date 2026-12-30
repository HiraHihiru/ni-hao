import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { GroupScope } from '../agent/domain.ts';
import type { SourceVisibility } from '../boundary/access.ts';
import type { KnowledgeStore } from '../knowledge/store.ts';
import { redactForDream } from './dream-redact.ts';
import type { DreamConflictWarning } from './dream-schemas.ts';
import type { DreamItem, DreamItemKind, DreamItemStatus, DreamItemSummary, DreamStore } from './dream-store.ts';

export type { DreamItemKind, DreamItemStatus };

export interface ApproveDreamResult {
  readonly status: 'approved';
  readonly itemId: string;
  readonly kind: DreamItemKind;
  readonly sourceId?: string;
  readonly visibility?: SourceVisibility;
  readonly updatedChunks?: number;
  readonly mergedIntoSourceId?: string;
  readonly linkedTargetSourceId?: string;
  readonly caseId?: string;
  readonly casePath?: string;
  readonly taskPath?: string;
  readonly caseRecordInput?: unknown;
  readonly evalTask?: unknown;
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

export function listDreamItemSummaries(
  dreamStore: DreamStore,
  group: GroupScope,
  options: { status?: DreamItemStatus; kind?: DreamItemKind; limit?: number; maxPreviewChars?: number } = {},
): DreamItemSummary[] {
  return dreamStore.listItemSummaries(group, options);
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

function cleanOverride(value: string | undefined, maxLen: number, label: string): string | undefined {
  if (value === undefined) return undefined;
  const redacted = redactForDream(value).trim().slice(0, maxLen);
  if (!redacted) throw new Error(`Revised ${label} cannot be empty`);
  return redacted;
}

function mergeDraftIntoExistingSource(params: {
  store: KnowledgeStore;
  group: GroupScope;
  targetSourceId: string;
  mergeMode?: 'append' | 'replace';
  draftMarkdown: string;
  titleOverride?: string;
  visibility?: SourceVisibility;
}): { merged: boolean; sourceId?: string; visibility?: SourceVisibility } {
  const existing = params.store.readSourceFullMarkdown(params.group, params.targetSourceId);
  if (!existing) return { merged: false };
  const draftTrimmed = params.draftMarkdown.trim();
  const nextText = params.mergeMode === 'replace'
    ? draftTrimmed
    : existing.text.includes(draftTrimmed)
      ? existing.text
      : `${existing.text.trimEnd()}\n\n---\n\n${draftTrimmed}`;
  const visibility = params.visibility ?? existing.visibility;
  const updated = params.store.updateSourceContent(params.group, params.targetSourceId, {
    ...(params.titleOverride !== undefined ? { title: params.titleOverride } : {}),
    text: nextText,
    status: existing.status,
    visibility,
  });
  if (!updated.updated) return { merged: false };
  return { merged: true, sourceId: params.targetSourceId, visibility: updated.visibility ?? visibility };
}

interface ApproveContext {
  store: KnowledgeStore;
  dreamStore: DreamStore;
  group: GroupScope;
  item: DreamItem;
  reviewer: string;
  now: number;
  date: string;
  visibility?: SourceVisibility;
  title?: string;
  markdown?: string;
}

function linkConflictWarningIfPresent(
  ctx: ApproveContext,
  sourceId: string,
  warning?: DreamConflictWarning,
): string | undefined {
  if (!warning || sourceId === warning.targetSourceId) return undefined;
  const res = ctx.store.upsertSourceLink(ctx.group, {
    fromSourceId: sourceId,
    toSourceId: warning.targetSourceId,
    relation: warning.relation === 'supersede' ? 'supersedes' : 'conflicts',
    note: warning.note,
    createdBy: 'dream-review',
    now: ctx.now,
  });
  return res.ok ? warning.targetSourceId : undefined;
}

function approveTagEnrich(ctx: ApproveContext): ApproveDreamResult {
  const { item } = ctx;
  if (item.payload.kind !== 'source-tag-enrich') throw new Error('Invalid payload kind');
  if (ctx.title !== undefined || ctx.visibility !== undefined) {
    throw new Error('title/visibility overrides are not supported for source-tag-enrich items');
  }
  const tagList = ctx.markdown !== undefined
    ? ctx.markdown.split(/\r?\n/u).map(line => redactForDream(line.trim())).filter(Boolean)
    : [...item.payload.tags, ...(item.payload.faqQueries ?? [])];
  if (!tagList.length) throw new Error('Revised tags cannot be empty');
  const res = ctx.store.enrichSourceTags(ctx.group, item.payload.sourceId, tagList, { heading: item.payload.targetHeading });
  if (!res.updated) throw new Error(`Target source not found: ${item.payload.sourceId}`);
  ctx.dreamStore.setItemStatus(ctx.group, item.id, 'approved', ctx.reviewer, ctx.now);
  return { status: 'approved', itemId: item.id, kind: item.kind, sourceId: item.payload.sourceId, updatedChunks: res.updatedChunks };
}

function approveFillKb(ctx: ApproveContext): ApproveDreamResult {
  const { item } = ctx;
  if (item.payload.kind !== 'gap-fill-kb') throw new Error('Invalid payload kind');
  const titleOverride = cleanOverride(ctx.title, 160, 'title');
  const text = cleanOverride(ctx.markdown, 24_000, 'markdown') ?? item.payload.draftMarkdown;
  if (item.payload.targetSourceId) {
    const merged = mergeDraftIntoExistingSource({
      store: ctx.store, group: ctx.group, targetSourceId: item.payload.targetSourceId,
      mergeMode: item.payload.mergeMode, draftMarkdown: text, titleOverride, visibility: ctx.visibility,
    });
    if (merged.merged) {
      ctx.dreamStore.setItemStatus(ctx.group, item.id, 'approved', ctx.reviewer, ctx.now);
      return { status: 'approved', itemId: item.id, kind: item.kind, sourceId: merged.sourceId, mergedIntoSourceId: merged.sourceId, visibility: merged.visibility };
    }
  }
  const visibility = ctx.visibility ?? 'private';
  const imported = ctx.store.importSource(ctx.group, {
    key: `dream-kb:${item.id}`, title: titleOverride ?? item.payload.suggestedTitle, text,
    kind: 'local', visibility, status: 'verified', sourceType: 'document', origin: `盲区补库 · ${ctx.date}`,
  });
  const linkedTargetSourceId = linkConflictWarningIfPresent(ctx, imported.sourceId, item.payload.conflictWarning);
  ctx.dreamStore.setItemStatus(ctx.group, item.id, 'approved', ctx.reviewer, ctx.now);
  return { status: 'approved', itemId: item.id, kind: item.kind, sourceId: imported.sourceId, visibility, ...(linkedTargetSourceId ? { linkedTargetSourceId } : {}) };
}

function approveGroupDistill(ctx: ApproveContext): ApproveDreamResult {
  const { item } = ctx;
  if (item.payload.kind !== 'group-distill') throw new Error('Invalid payload kind');
  const title = cleanOverride(ctx.title, 160, 'title');
  const text = cleanOverride(ctx.markdown, 24_000, 'markdown');
  if (item.payload.targetSourceId) {
    const merged = mergeDraftIntoExistingSource({
      store: ctx.store, group: ctx.group, targetSourceId: item.payload.targetSourceId,
      mergeMode: item.payload.mergeMode, draftMarkdown: text ?? item.payload.draftMarkdown, titleOverride: title, visibility: ctx.visibility,
    });
    if (merged.merged) {
      ctx.dreamStore.setItemStatus(ctx.group, item.id, 'approved', ctx.reviewer, ctx.now);
      return { status: 'approved', itemId: item.id, kind: item.kind, sourceId: merged.sourceId, mergedIntoSourceId: merged.sourceId, visibility: merged.visibility };
    }
  }
  const visibility = ctx.visibility ?? 'private';
  if (!item.draftSourceId) {
    const imported = ctx.store.importSource(ctx.group, {
      key: `dream-distill:${item.id}`, title: title ?? item.payload.title, text: text ?? item.payload.draftMarkdown,
      kind: 'local', visibility, status: 'verified', sourceType: 'group-distilled', origin: `群讨论整理 · ${ctx.date}`,
    });
    const linkedTargetSourceId = linkConflictWarningIfPresent(ctx, imported.sourceId, item.payload.conflictWarning);
    ctx.dreamStore.setItemStatus(ctx.group, item.id, 'approved', ctx.reviewer, ctx.now);
    return { status: 'approved', itemId: item.id, kind: item.kind, sourceId: imported.sourceId, visibility, ...(linkedTargetSourceId ? { linkedTargetSourceId } : {}) };
  }
  const updated = (title !== undefined || text !== undefined)
    ? ctx.store.updateSourceContent(ctx.group, item.draftSourceId, { title, text, status: 'verified', visibility })
    : ctx.store.updateSourceStatus(ctx.group, item.draftSourceId, 'verified', visibility);
  if (!updated.updated) throw new Error(`Draft source not found: ${item.draftSourceId}`);
  const linkedTargetSourceId = linkConflictWarningIfPresent(ctx, item.draftSourceId, item.payload.conflictWarning);
  ctx.dreamStore.setItemStatus(ctx.group, item.id, 'approved', ctx.reviewer, ctx.now);
  return { status: 'approved', itemId: item.id, kind: item.kind, sourceId: item.draftSourceId, visibility, ...(linkedTargetSourceId ? { linkedTargetSourceId } : {}) };
}

export function approveDreamItem(params: {
  store: KnowledgeStore;
  dreamStore: DreamStore;
  group: GroupScope;
  itemId: string;
  visibility?: SourceVisibility;
  outPath?: string;
  reviewer?: string;
  title?: string;
  markdown?: string;
  inlineArtifacts?: boolean;
  now?: number;
}): ApproveDreamResult {
  const item = params.dreamStore.getItem(params.group, params.itemId);
  if (!item) throw new Error(`Dream item not found: ${params.itemId}`);
  if (item.status !== 'pending') throw new Error(`Dream item ${params.itemId} is already ${item.status}`);

  const now = params.now ?? Date.now();
  const ctx: ApproveContext = {
    store: params.store, dreamStore: params.dreamStore, group: params.group, item,
    reviewer: (params.reviewer?.trim() || 'admin').slice(0, 80), now, date: new Date(now).toISOString().slice(0, 10),
    visibility: params.visibility, title: params.title, markdown: params.markdown,
  };

  if (item.payload.kind === 'source-tag-enrich') return approveTagEnrich(ctx);
  if (item.payload.kind === 'gap-fill-kb') return approveFillKb(ctx);
  if (item.payload.kind === 'group-distill') return approveGroupDistill(ctx);

  if (params.title !== undefined || params.markdown !== undefined) {
    throw new Error('title/markdown overrides are not supported for gap-promote-eval items');
  }
  if (!params.outPath?.trim() && !params.inlineArtifacts) {
    throw new Error('--out <dir> is required when approving gap-promote-eval items');
  }
  const { caseId, caseRecordInput, evalTask } = buildEvalArtifacts(item, ctx.reviewer);
  let casePath: string | undefined;
  let taskPath: string | undefined;
  if (params.outPath?.trim()) {
    const outDir = resolve(params.outPath);
    mkdirSync(outDir, { recursive: true });
    casePath = join(outDir, `${caseId}.case.json`);
    taskPath = join(outDir, `${caseId}.task.json`);
    writeFileSync(casePath, `${JSON.stringify(caseRecordInput, null, 2)}\n`, 'utf8');
    writeFileSync(taskPath, `${JSON.stringify(evalTask, null, 2)}\n`, 'utf8');
  }
  params.dreamStore.setItemStatus(params.group, item.id, 'approved', ctx.reviewer, now);
  return {
    status: 'approved',
    itemId: item.id,
    kind: item.kind,
    caseId,
    ...(casePath ? { casePath } : {}),
    ...(taskPath ? { taskPath } : {}),
    ...(params.inlineArtifacts ? { caseRecordInput, evalTask } : {}),
  };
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
