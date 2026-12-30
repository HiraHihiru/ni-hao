import type { GroupScope } from '../agent/domain.ts';
import {
  DREAM_ITEM_KINDS,
  DREAM_ITEM_STATUSES,
  type DreamItemKind,
  type DreamItemStatus,
} from './dream-schemas.ts';

const DREAM_PREVIEW_MAX_CHARS = 600;

export interface DreamItemSummary {
  readonly id: string;
  readonly group: GroupScope;
  readonly runId: string;
  readonly kind: DreamItemKind;
  readonly status: DreamItemStatus;
  readonly title: string;
  readonly draftSourceId: string | null;
  readonly targetSourceId?: string;
  readonly mergeMode?: 'append' | 'replace';
  readonly preview: string;
  readonly previewTruncated: boolean;
  readonly createdAt: number;
  readonly reviewedAt: number | null;
  readonly reviewedBy: string | null;
}

function readTrimmedString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readStringArray(obj: Record<string, unknown>, key: string): string[] {
  const val = obj[key];
  if (!Array.isArray(val)) return [];
  const out: string[] = [];
  for (const item of val) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.push(item.trim());
    }
  }
  return out;
}

function buildTagEnrichPreview(payload: Record<string, unknown>, rowTitle: string, id: string): { title: string; body: string } {
  const sourceId = readTrimmedString(payload, 'sourceId');
  const sourceTitle = readTrimmedString(payload, 'sourceTitle');
  const targetHeading = readTrimmedString(payload, 'targetHeading');
  const title = rowTitle || sourceTitle || sourceId || id;
  const lines: string[] = [];
  if (sourceId) {
    lines.push(`目标来源: ${sourceId}${targetHeading ? ` · ${targetHeading}` : ''}`);
  }
  lines.push(...readStringArray(payload, 'tags'));
  lines.push(...readStringArray(payload, 'faqQueries'));
  return { title, body: lines.join('\n') };
}

function buildDefaultPreview(payload: Record<string, unknown>, rowTitle: string, id: string): { title: string; body: string } {
  const title = rowTitle
    || readTrimmedString(payload, 'suggestedTitle')
    || readTrimmedString(payload, 'topic')
    || readTrimmedString(payload, 'question')
    || id;
  const draftMarkdown = readTrimmedString(payload, 'draftMarkdown');
  if (draftMarkdown) {
    return { title, body: draftMarkdown };
  }
  const question = readTrimmedString(payload, 'question');
  if (question) {
    const lines = [`Q: ${question}`];
    const expectedBehavior = readTrimmedString(payload, 'expectedBehavior');
    const context = readTrimmedString(payload, 'context');
    if (expectedBehavior) lines.push(`Expected: ${expectedBehavior}`);
    if (context) lines.push(`Context: ${context}`);
    return { title, body: lines.join('\n\n') };
  }
  const qaPairs = payload.qaPairs;
  if (Array.isArray(qaPairs) && qaPairs.length > 0) {
    const blocks: string[] = [];
    for (const pair of qaPairs) {
      if (typeof pair !== 'object' || pair === null || Array.isArray(pair)) continue;
      const rec = pair as Record<string, unknown>;
      const q = readTrimmedString(rec, 'question');
      const a = readTrimmedString(rec, 'answer');
      if (q || a) blocks.push(`## ${q ?? ''}\n${a ?? ''}`);
    }
    if (blocks.length > 0) return { title, body: blocks.join('\n\n') };
  }
  return { title, body: readTrimmedString(payload, 'summary') ?? '' };
}

export function decodeDreamItemSummaryRow(
  row: Record<string, unknown>,
  maxPreviewChars = DREAM_PREVIEW_MAX_CHARS,
): DreamItemSummary | undefined {
  try {
    const kindRaw = String(row.kind);
    const statusRaw = String(row.status);
    if (!DREAM_ITEM_KINDS.has(kindRaw) || !DREAM_ITEM_STATUSES.has(statusRaw)) return undefined;
    const parsed: unknown = JSON.parse(String(row.payload_json));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const payload = parsed as Record<string, unknown>;
    if (payload.kind !== kindRaw) return undefined;

    const id = String(row.id);
    const rowTitle = typeof row.title === 'string' ? row.title.trim() : '';
    const derived = kindRaw === 'source-tag-enrich'
      ? buildTagEnrichPreview(payload, rowTitle, id)
      : buildDefaultPreview(payload, rowTitle, id);

    const boundedLimit = Number.isFinite(maxPreviewChars)
      ? Math.max(80, Math.min(2000, Math.trunc(maxPreviewChars)))
      : DREAM_PREVIEW_MAX_CHARS;
    const previewTruncated = derived.body.length > boundedLimit;
    const preview = previewTruncated ? derived.body.slice(0, boundedLimit) : derived.body;

    const targetSourceId = (kindRaw === 'gap-fill-kb' || kindRaw === 'group-distill')
      ? readTrimmedString(payload, 'targetSourceId')
      : undefined;
    const rawMergeMode = payload.mergeMode;
    const mergeMode = rawMergeMode === 'append' || rawMergeMode === 'replace' ? rawMergeMode : undefined;

    return {
      id,
      group: String(row.scope) as GroupScope,
      runId: String(row.run_id),
      kind: kindRaw as DreamItemKind,
      status: statusRaw as DreamItemStatus,
      title: derived.title,
      draftSourceId: typeof row.draft_source_id === 'string' ? row.draft_source_id : null,
      ...(targetSourceId ? { targetSourceId } : {}),
      ...(mergeMode ? { mergeMode } : {}),
      preview,
      previewTruncated,
      createdAt: Number(row.created_at),
      reviewedAt: row.reviewed_at === null || row.reviewed_at === undefined ? null : Number(row.reviewed_at),
      reviewedBy: typeof row.reviewed_by === 'string' ? row.reviewed_by : null,
    };
  } catch {
    return undefined;
  }
}
