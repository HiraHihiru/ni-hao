import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { GroupScope } from '../agent/domain.ts';
import type { KnowledgeStore } from '../knowledge/store.ts';
import type { DreamExistingSource, DreamModel, GapTriageOutput, GroupDistillOutput } from './dream-model.ts';
import { anonymizeGapRecords, anonymizeGroupMessages, redactForDream, SpeakerAnonymizer } from './dream-redact.ts';
import { buildDreamExistingSources, redactConflictWarning, resolveTargetMerge, validateAndRedactConflictWarning } from './dream-source-context.ts';
import type { DreamGroupCursor, DreamItemPayload, DreamStore } from './dream-store.ts';

const DEFAULT_SINCE_MS = 24 * 60 * 60 * 1000;

export type DreamMode = 'all' | 'gaps' | 'group';

export interface RunDreamOptions {
  readonly store: KnowledgeStore;
  readonly dreamStore: DreamStore;
  readonly model: DreamModel;
  readonly group: GroupScope;
  readonly mode?: DreamMode;
  readonly sinceMs?: number;
  readonly maxMessages?: number;
  readonly maxGaps?: number;
  readonly maxLlmCalls?: number;
  readonly dryRun?: boolean;
  readonly useCursor?: boolean;
  readonly resetCursor?: boolean;
  readonly reportOut?: string;
  readonly includeReport?: boolean;
  readonly now?: number;
  readonly signal?: AbortSignal;
}

export interface DreamRunReport {
  readonly runId: string;
  readonly group: GroupScope;
  readonly mode: DreamMode;
  readonly dryRun: boolean;
  readonly date: string;
  readonly gapsRead: number;
  readonly messagesRead: number;
  readonly llmCalls: number;
  readonly createdItems: { readonly fillKb: number; readonly promoteEval: number; readonly groupDistill: number; readonly tagEnrich: number };
  readonly conflictWarnings?: number;
  readonly skippedDuplicates: number;
  readonly gapsTriaged: number;
  readonly gapsIgnored: number;
  readonly cursorBefore?: DreamGroupCursor | null;
  readonly cursorAfter?: DreamGroupCursor | null;
  readonly hasMoreMessages?: boolean;
  readonly remainingMessages?: number;
  readonly reportPath?: string;
  readonly reportMarkdown?: string;
  readonly previewItems?: readonly { readonly id: string; readonly kind: DreamItemPayload['kind']; readonly title: string }[];
}

function clampBound(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function deterministicItemId(group: GroupScope, kind: DreamItemPayload['kind'], key: string): string {
  return createHash('sha256').update(`${group}\0${kind}\0${key.toLowerCase().trim()}`).digest('hex').slice(0, 24);
}

const redactClamped = (text: string, max: number) => redactForDream(text).slice(0, max);

function redactTriageOutput(output: GapTriageOutput): GapTriageOutput {
  const enrichTags = (output.enrichTags ?? [])
    .map(entry => ({
      topic: redactClamped(entry.topic, 160), summary: redactClamped(entry.summary, 1000),
      sourceId: entry.sourceId, sourceTitle: redactClamped(entry.sourceTitle, 160),
      ...(entry.targetHeading ? { targetHeading: redactClamped(entry.targetHeading, 160) } : {}),
      tags: entry.tags.map(redactForDream).filter(Boolean),
      ...(entry.faqQueries ? { faqQueries: entry.faqQueries.map(redactForDream).filter(Boolean) } : {}),
      gapIds: [...entry.gapIds],
    }))
    .filter(entry => entry.tags.length > 0);
  return {
    fillKb: output.fillKb.map(entry => ({
      topic: redactClamped(entry.topic, 160), summary: redactClamped(entry.summary, 1000),
      suggestedTitle: redactClamped(entry.suggestedTitle, 160), draftMarkdown: redactClamped(entry.draftMarkdown, 24_000),
      gapIds: [...entry.gapIds],
      ...(entry.targetSourceId ? { targetSourceId: entry.targetSourceId } : {}),
      ...(entry.mergeMode ? { mergeMode: entry.mergeMode } : {}),
      ...(entry.conflictWarning ? { conflictWarning: redactConflictWarning(entry.conflictWarning) } : {}),
    })),
    promoteEval: output.promoteEval.map(entry => ({
      ...entry, topic: redactClamped(entry.topic, 160), question: redactClamped(entry.question, 4000),
      context: redactClamped(entry.context, 4000),
      ...(entry.observedAnswer ? { observedAnswer: redactClamped(entry.observedAnswer, 4000) } : {}),
      expectedBehavior: redactClamped(entry.expectedBehavior, 4000),
      rubric: entry.rubric.map(rule => ({ ...rule, criterion: redactClamped(rule.criterion, 2000) })),
    })),
    enrichTags,
    ignoredGapIds: [...output.ignoredGapIds],
    hotGapTopics: output.hotGapTopics.map(redactForDream).filter(Boolean),
  };
}

function redactDistillOutput(output: GroupDistillOutput): GroupDistillOutput {
  return {
    distillations: output.distillations.map(entry => ({
      topic: redactClamped(entry.topic, 160), title: redactClamped(entry.title, 160), summary: redactClamped(entry.summary, 1000),
      qaPairs: entry.qaPairs.map(pair => ({ question: redactClamped(pair.question, 1000), answer: redactClamped(pair.answer, 4000) })),
      draftMarkdown: redactClamped(entry.draftMarkdown, 24_000), messageRefs: [...entry.messageRefs],
      ...(entry.targetSourceId ? { targetSourceId: entry.targetSourceId } : {}),
      ...(entry.mergeMode ? { mergeMode: entry.mergeMode } : {}),
      ...(entry.conflictWarning ? { conflictWarning: redactConflictWarning(entry.conflictWarning) } : {}),
    })),
    reportSummary: {
      hotTopics: output.reportSummary.hotTopics.map(redactForDream).filter(Boolean),
      resolvedHighlights: output.reportSummary.resolvedHighlights.map(redactForDream).filter(Boolean),
    },
  };
}

function renderDailyReportMarkdown(params: {
  group: GroupScope;
  date: string;
  messagesRead: number;
  gapsRead: number;
  triage?: GapTriageOutput;
  distill?: GroupDistillOutput;
  createdCount: { fillKb: number; promoteEval: number; groupDistill: number; tagEnrich: number };
  conflictWarnings?: number;
}): string {
  const hotTopics = params.distill?.reportSummary.hotTopics ?? [];
  const highlights = params.distill?.reportSummary.resolvedHighlights ?? [];
  const hotGaps = params.triage?.hotGapTopics ?? [];
  const tagEnrichPart = params.createdCount.tagEnrich > 0 ? `、标签/问法增强 ${params.createdCount.tagEnrich} 项` : '';
  const conflictPart = (params.conflictWarnings ?? 0) > 0 ? `（含 ${params.conflictWarnings} 项潜在冲突/替代提醒）` : '';
  const lines: string[] = [
    `# 群日报（${params.date}）`,
    '',
    `- 群作用域：${params.group}`,
    `- 离线窗口统计：扫描群消息 ${params.messagesRead} 条、未处理知识盲区 ${params.gapsRead} 条`,
    `- 新增待审草稿：补库建议 ${params.createdCount.fillKb} 项、评测晋升 ${params.createdCount.promoteEval} 项、群讨论沉淀 ${params.createdCount.groupDistill} 项${tagEnrichPart}${conflictPart}`,
    '',
    '## 热门话题',
    ...(hotTopics.length ? hotTopics.map(item => `- ${redactForDream(item)}`) : ['- （本窗口暂无显著热门话题）']),
    '',
    '## 已解决问题速览',
    ...(highlights.length ? highlights.map(item => `- ${redactForDream(item)}`) : ['- （本窗口暂无可提炼的回复解答链）']),
    '',
    '## 高频知识盲区',
    ...(hotGaps.length ? hotGaps.map(item => `- ${redactForDream(item)}`) : ['- （本窗口暂无新增知识盲区）']),
    '',
    '## 待审草稿与后续动作',
    `- 请使用 \`dream-review list --db <file> --group ${params.group} --status pending\` 查看待审项，并使用 \`dream-review approve\` / \`reject\` 离线审核。`,
    '',
  ];
  return lines.join('\n');
}

interface PersistParams {
  options: RunDreamOptions;
  runId: string;
  date: string;
  startedAt: number;
  fillKbList: GapTriageOutput['fillKb'];
  promoteEvalList: GapTriageOutput['promoteEval'];
  enrichTagsList: NonNullable<GapTriageOutput['enrichTags']>;
  distillList: GroupDistillOutput['distillations'];
  openGapIdSet: ReadonlySet<number>;
  validMessageRefSet: ReadonlySet<string>;
  validSourceMap: ReadonlyMap<string, DreamExistingSource>;
}

function persistDreamItems(params: PersistParams) {
  const { options, runId, date, startedAt, fillKbList, promoteEvalList, enrichTagsList, distillList, openGapIdSet, validMessageRefSet, validSourceMap } = params;
  const createdItems = { fillKb: 0, promoteEval: 0, groupDistill: 0, tagEnrich: 0 };
  const previewItems: { id: string; kind: DreamItemPayload['kind']; title: string }[] = [];
  let skippedDuplicates = 0;
  let conflictWarnings = 0;

  for (const entry of fillKbList) {
    const id = deterministicItemId(options.group, 'gap-fill-kb', entry.topic);
    previewItems.push({ id, kind: 'gap-fill-kb', title: entry.suggestedTitle });
    if (options.dryRun) continue;
    const matchedGaps = entry.gapIds.filter(gid => openGapIdSet.has(gid));
    const { targetSourceId: _t, mergeMode: _m, conflictWarning: rawWarning, ...rest } = entry;
    const merge = resolveTargetMerge(entry, validSourceMap);
    const conflictWarning = validateAndRedactConflictWarning(rawWarning, validSourceMap);
    const inserted = options.dreamStore.upsertItem({
      id, group: options.group, runId, kind: 'gap-fill-kb', title: entry.suggestedTitle,
      payload: { kind: 'gap-fill-kb', ...rest, ...merge, ...(conflictWarning ? { conflictWarning } : {}), gapIds: matchedGaps },
      evidenceRefs: matchedGaps.map(gid => `gap:${gid}`), createdAt: startedAt,
    });
    if (inserted.created) { createdItems.fillKb++; if (conflictWarning) conflictWarnings++; }
    else skippedDuplicates++;
  }

  for (const entry of promoteEvalList) {
    const id = deterministicItemId(options.group, 'gap-promote-eval', entry.question);
    previewItems.push({ id, kind: 'gap-promote-eval', title: entry.topic });
    if (options.dryRun) continue;
    const matchedGaps = entry.gapIds.filter(gid => openGapIdSet.has(gid));
    const inserted = options.dreamStore.upsertItem({
      id, group: options.group, runId, kind: 'gap-promote-eval', title: entry.topic,
      payload: { kind: 'gap-promote-eval', ...entry, gapIds: matchedGaps },
      evidenceRefs: matchedGaps.map(gid => `gap:${gid}`), createdAt: startedAt,
    });
    if (inserted.created) createdItems.promoteEval++;
    else skippedDuplicates++;
  }

  for (const entry of enrichTagsList) {
    const target = validSourceMap.get(entry.sourceId);
    if (!target) continue;
    const id = deterministicItemId(options.group, 'source-tag-enrich', `${entry.sourceId}:${entry.topic}`);
    previewItems.push({ id, kind: 'source-tag-enrich', title: entry.topic });
    if (options.dryRun) continue;
    const matchedGaps = entry.gapIds.filter(gid => openGapIdSet.has(gid));
    const inserted = options.dreamStore.upsertItem({
      id, group: options.group, runId, kind: 'source-tag-enrich', title: entry.topic,
      draftSourceId: null,
      payload: { kind: 'source-tag-enrich', ...entry, sourceTitle: target.title, gapIds: matchedGaps },
      evidenceRefs: matchedGaps.map(gid => `gap:${gid}`), createdAt: startedAt,
    });
    if (inserted.created) createdItems.tagEnrich++;
    else skippedDuplicates++;
  }

  for (const entry of distillList) {
    const id = deterministicItemId(options.group, 'group-distill', entry.topic);
    previewItems.push({ id, kind: 'group-distill', title: entry.title });
    if (options.dryRun) continue;
    if (options.dreamStore.hasItem(options.group, id)) { skippedDuplicates++; continue; }
    const refs = entry.messageRefs.filter(ref => validMessageRefSet.has(ref));
    const { targetSourceId: _t, mergeMode: _m, conflictWarning: rawWarning, ...rest } = entry;
    const merge = resolveTargetMerge(entry, validSourceMap);
    const conflictWarning = validateAndRedactConflictWarning(rawWarning, validSourceMap);
    const draftSourceId = merge.targetSourceId
      ? null
      : options.store.importSource(options.group, {
        key: `dream-distill:${id}`, title: entry.title, text: entry.draftMarkdown,
        kind: 'local', visibility: 'private', status: 'draft', sourceType: 'group-distilled', origin: `群讨论整理 · ${date}`,
      }).sourceId;
    const inserted = options.dreamStore.upsertItem({
      id, group: options.group, runId, kind: 'group-distill', title: entry.title,
      draftSourceId, payload: { kind: 'group-distill', ...rest, ...merge, ...(conflictWarning ? { conflictWarning } : {}), messageRefs: refs },
      evidenceRefs: refs, createdAt: startedAt,
    });
    if (inserted.created) { createdItems.groupDistill++; if (conflictWarning) conflictWarnings++; }
    else skippedDuplicates++;
  }

  return { createdItems, previewItems, skippedDuplicates, conflictWarnings };
}

function computeCursorState(params: {
  options: RunDreamOptions;
  mode: DreamMode;
  startedAt: number;
  windowStart: number;
  priorCursor: DreamGroupCursor | undefined;
  lastMessage: { receivedAt: number; rowId?: number; messageId: string } | undefined;
}) {
  const { options, mode, startedAt, windowStart, priorCursor, lastMessage } = params;
  const candidateCursor: DreamGroupCursor | undefined = (mode !== 'gaps' && lastMessage?.rowId !== undefined)
    ? { lastReceivedAt: lastMessage.receivedAt, lastRowId: lastMessage.rowId, lastMessageId: lastMessage.messageId, updatedAt: startedAt }
    : undefined;
  const srcCursor = candidateCursor ?? priorCursor;
  const countCursor = srcCursor ? { receivedAt: srcCursor.lastReceivedAt, rowId: srcCursor.lastRowId } : undefined;
  const remainingMessages = mode === 'gaps' ? 0 : options.store.groupMessages.countWindow(options.group, {
    after: windowStart, before: startedAt, ...(countCursor ? { afterCursor: countCursor } : {}),
  });
  return { candidateCursor, remainingMessages };
}

export async function runDream(options: RunDreamOptions): Promise<DreamRunReport> {
  const startedAt = options.now ?? Date.now();
  const mode: DreamMode = options.mode ?? 'all';
  const dryRun = Boolean(options.dryRun);
  const useCursor = options.useCursor ?? true;
  const resetCursor = Boolean(options.resetCursor);
  const sinceMs = Math.max(60_000, Math.trunc(options.sinceMs ?? DEFAULT_SINCE_MS));
  const maxMessages = clampBound(options.maxMessages, 200, 1, 500);
  const maxGaps = clampBound(options.maxGaps, 100, 1, 200);
  const maxLlmCalls = clampBound(options.maxLlmCalls, 4, 1, 10);
  const windowStart = Math.max(0, startedAt - sinceMs);
  const date = new Date(startedAt).toISOString().slice(0, 10);
  const runId = `dream-${createHash('sha256').update(`${options.group}:${startedAt}:${mode}`).digest('hex').slice(0, 16)}`;

  const priorCursor = mode !== 'gaps' && useCursor && !resetCursor ? options.dreamStore.getGroupCursor(options.group) : undefined;
  const gaps = mode === 'group' ? [] : options.store.gaps.listOpen(options.group, { after: windowStart, before: startedAt, limit: maxGaps });
  const messages = mode === 'gaps' ? [] : options.store.groupMessages.listWindow(options.group, {
    after: windowStart, before: startedAt,
    ...(priorCursor ? { afterCursor: { receivedAt: priorCursor.lastReceivedAt, rowId: priorCursor.lastRowId } } : {}),
    order: useCursor ? 'asc' : 'desc', limit: maxMessages,
  });

  const anonymizer = new SpeakerAnonymizer();
  const redactedGaps = anonymizeGapRecords(gaps, anonymizer);
  const redactedMessages = anonymizeGroupMessages(messages, anonymizer);

  const existingSources = buildDreamExistingSources(options.store, options.group, redactedGaps, redactedMessages, 50);
  const validSourceMap = new Map(existingSources.map(s => [s.sourceId, s]));

  let llmCalls = 0;
  let distillExecuted = false;
  let triage: GapTriageOutput | undefined;
  let distill: GroupDistillOutput | undefined;

  const runTriage = () => options.model.triageGaps({ group: options.group, gaps: redactedGaps, existingSources }, options.signal).then(redactTriageOutput);
  const runDistill = () => options.model.distillGroupChat({ group: options.group, date, messages: redactedMessages, existingSources }, options.signal).then(redactDistillOutput);

  if (redactedGaps.length > 0 && redactedMessages.length > 0 && maxLlmCalls >= 2) {
    llmCalls = 2;
    distillExecuted = true;
    [triage, distill] = await Promise.all([runTriage(), runDistill()]);
  } else if (redactedGaps.length > 0 && llmCalls < maxLlmCalls) {
    llmCalls++;
    triage = await runTriage();
  } else if (redactedMessages.length > 0 && llmCalls < maxLlmCalls) {
    llmCalls++;
    distill = await runDistill();
    distillExecuted = true;
  }

  const openGapIdSet = new Set(gaps.map(gap => gap.id));
  const validMessageRefSet = new Set(redactedMessages.map(msg => msg.ref));
  const fillKbList = triage?.fillKb ?? [];
  const promoteEvalList = triage?.promoteEval ?? [];
  const enrichTagsList = triage?.enrichTags ?? [];
  const distillList = distill?.distillations ?? [];

  const { createdItems, previewItems, skippedDuplicates, conflictWarnings } = persistDreamItems({
    options, runId, date, startedAt, fillKbList, promoteEvalList, enrichTagsList, distillList, openGapIdSet, validMessageRefSet, validSourceMap,
  });

  const ignoredSet = new Set((triage?.ignoredGapIds ?? []).filter(gid => openGapIdSet.has(gid)));
  const triagedSet = new Set<number>();
  for (const entry of [...fillKbList, ...promoteEvalList, ...enrichTagsList]) {
    for (const gid of entry.gapIds) if (openGapIdSet.has(gid) && !ignoredSet.has(gid)) triagedSet.add(gid);
  }
  for (const gap of gaps) if (!ignoredSet.has(gap.id)) triagedSet.add(gap.id);

  const reportMarkdown = (options.includeReport || !dryRun)
    ? renderDailyReportMarkdown({
      group: options.group, date, messagesRead: messages.length, gapsRead: gaps.length,
      triage, distill, createdCount: createdItems, conflictWarnings,
    })
    : undefined;

  const { candidateCursor, remainingMessages } = computeCursorState({
    options, mode, startedAt, windowStart, priorCursor, lastMessage: messages.at(-1),
  });

  let reportPath: string | undefined;
  if (!dryRun) {
    if (triagedSet.size) options.store.gaps.markTriaged(options.group, [...triagedSet], 'triaged');
    if (ignoredSet.size) options.store.gaps.markTriaged(options.group, [...ignoredSet], 'ignored');
    if (options.reportOut && reportMarkdown !== undefined) {
      reportPath = resolve(options.reportOut);
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, reportMarkdown, 'utf8');
    }
    if (resetCursor && messages.length === 0) options.dreamStore.resetGroupCursor(options.group);
    if (useCursor && distillExecuted && candidateCursor) options.dreamStore.saveGroupCursor(options.group, candidateCursor);
    options.dreamStore.recordRun({
      runId, group: options.group, mode, startedAt, finishedAt: options.now ?? Date.now(),
      gapsProcessed: gaps.length, messagesProcessed: messages.length, llmCalls, reportPath,
      ...(reportMarkdown !== undefined ? { reportMarkdown } : {}),
    });
  }

  const cursorAfter = (!dryRun && useCursor && distillExecuted && candidateCursor)
    ? candidateCursor
    : (resetCursor && !dryRun ? null : (priorCursor ?? null));

  return {
    runId, group: options.group, mode, dryRun, date,
    gapsRead: gaps.length, messagesRead: messages.length, llmCalls,
    createdItems, skippedDuplicates,
    ...(conflictWarnings > 0 ? { conflictWarnings } : {}),
    gapsTriaged: dryRun ? 0 : triagedSet.size,
    gapsIgnored: dryRun ? 0 : ignoredSet.size,
    cursorBefore: priorCursor ?? null,
    cursorAfter,
    remainingMessages,
    hasMoreMessages: remainingMessages > 0,
    ...(reportPath ? { reportPath } : {}),
    ...(reportMarkdown !== undefined && (options.includeReport || !dryRun) ? { reportMarkdown } : {}),
    ...(dryRun ? { previewItems } : {}),
  };
}
