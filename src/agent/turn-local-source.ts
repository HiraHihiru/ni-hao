import type { SourceVisibility } from '../boundary/access.ts';
import { buildSectionIndex } from '../knowledge/document-map.ts';
import { findDocumentMatches, pickFocusedPassage, type DocumentMatch } from '../knowledge/document-reader.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import { isPrivateEvidence } from '../knowledge/source-policy.ts';
import type { UrlReadEvidence } from '../knowledge/url-reader.ts';
import { captureRetrieve } from '../ops/turn-capture.ts';
import type { AgentToolAction, Evidence } from './domain.ts';
import { recordPrivateContextTexts } from './turn-private-context.ts';
import { addEvidence, type TurnState } from './turn-state.ts';

type Range = [number, number];

function mergeRanges(list: readonly Range[]): Range[] {
  if (list.length <= 1) return list.map(r => [r[0], r[1]]);
  const sorted = [...list].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Range[] = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (cur[0] <= last[1]) last[1] = Math.max(last[1], cur[1]);
    else merged.push([cur[0], cur[1]]);
  }
  return merged;
}

function recordReadRange(map: Map<string, Range[]>, sourceId: string, start: number, end: number): void {
  if (end <= start) return;
  const existing = map.get(sourceId) ?? [];
  existing.push([start, end]);
  map.set(sourceId, mergeRanges(existing));
}

function isRangeCovered(map: Map<string, Range[]>, sourceId: string, start: number, end: number): boolean {
  const ranges = map.get(sourceId);
  if (!ranges?.length || end <= start) return false;
  return ranges.some(([lo, hi]) => lo <= start && hi >= end);
}

function computeUnreadRanges(map: Map<string, Range[]>, sourceId: string, textLength: number): Range[] {
  if (textLength <= 0) return [];
  const ranges = mergeRanges(map.get(sourceId) ?? []);
  if (!ranges.length) return [[0, textLength]];
  const unread: Range[] = [];
  let cursor = 0;
  for (const [lo, hi] of ranges) {
    if (lo > cursor) unread.push([cursor, Math.min(lo, textLength)]);
    cursor = Math.max(cursor, hi);
    if (unread.length >= 4 || cursor >= textLength) break;
  }
  if (unread.length < 4 && cursor < textLength) unread.push([cursor, textLength]);
  return unread;
}

function computeFindStartOffset(docText: string, matchOffset: number, requestedOffset: number, segmentChars: number): number {
  const maxStart = Math.max(0, docText.length - segmentChars);
  const rawStart = Math.max(requestedOffset, matchOffset - 1000);
  let snapped = rawStart;
  if (rawStart > requestedOffset && rawStart < matchOffset) {
    const nl = docText.indexOf('\n', rawStart);
    if (nl >= rawStart && nl - rawStart <= 200 && nl + 1 <= matchOffset) snapped = nl + 1;
  }
  return Math.min(snapped, maxStart);
}

function selectLocalPassage(
  docText: string,
  sections: readonly { title: string; offset: number }[],
  action: Extract<AgentToolAction, { kind: 'read-local-source' }>,
  segmentChars: number,
  ranges: Map<string, Range[]>,
  sourceId: string,
): {
  matches?: DocumentMatch[];
  passage: { offset: number; heading?: string; matched?: boolean; noMatchAfterOffset?: boolean };
} {
  const requestedOffset = action.offset ?? 0;
  if (action.find) {
    const matches = findDocumentMatches(
      docText,
      sections,
      action.find,
      8,
      requestedOffset > 0 ? { minOffset: requestedOffset } : undefined,
    );
    if (matches.length > 0) {
      const top = requestedOffset === 0
        ? (matches.find(m => !isRangeCovered(ranges, sourceId, m.offset, Math.min(docText.length, m.offset + 1))) ?? matches[0]!)
        : matches[0]!;
      const offset = computeFindStartOffset(docText, top.offset, requestedOffset, segmentChars);
      return {
        matches,
        passage: { offset, ...(top.heading ? { heading: top.heading } : {}), matched: true },
      };
    }
    if (requestedOffset > 0) {
      const earlier = findDocumentMatches(docText, sections, action.find, 5);
      return {
        ...(earlier.length > 0 ? { matches: earlier } : {}),
        passage: { offset: Math.min(requestedOffset, Math.max(0, docText.length - 1)), matched: false, noMatchAfterOffset: true },
      };
    }
    return { matches, passage: { offset: 0, matched: false } };
  }
  if (action.focus) {
    const scopedSections = requestedOffset > 0 ? sections.filter(s => s.offset >= requestedOffset) : sections;
    return { passage: pickFocusedPassage(docText, scopedSections, action.focus, segmentChars as typeof SEARCH_BUDGET.excerptChars) };
  }
  return { passage: { offset: requestedOffset } };
}

export function collectNeighborLinks(
  state: TurnState,
  sourceIds: readonly string[],
  excludeSourceIds: ReadonlySet<string>,
) {
  const uniqueIds = [...new Set(sourceIds.filter(Boolean))];
  if (uniqueIds.length === 0) return [];
  const links = captureRetrieve(
    {
      target: 'source-links',
      group: state.question.group,
      sourceIds: uniqueIds,
      ...(state.channelClearance !== 'private' ? { clearance: state.channelClearance } : {}),
    },
    () => state.store.listNeighborLinks(state.question.group, uniqueIds, {
      excludeSourceIds,
      limit: 6,
      clearance: state.channelClearance,
    }),
  );
  for (const link of links) {
    recordPrivateContextTexts(state, [
      link.visibility === 'private' ? link.title : undefined,
      link.note,
    ]);
  }
  return links.map(({ sourceId, title, relation, direction, viaSourceId, note }) => ({
    sourceId,
    title,
    relation,
    direction,
    viaSourceId,
    ...(note ? { note } : {}),
  }));
}

export function collectHitDocOutlines(
  state: TurnState,
  hitSourceIds: readonly string[],
  allHitsComplete: boolean,
  privateHitSourceIds?: ReadonlySet<string>,
) {
  const uniqueIds = [...new Set(hitSourceIds.filter(Boolean))];
  if (allHitsComplete || uniqueIds.length === 0) return [];
  const outlines = captureRetrieve(
    {
      target: 'local-doc-outlines',
      group: state.question.group,
      sourceIds: uniqueIds,
      ...(state.channelClearance !== 'private' ? { clearance: state.channelClearance } : {}),
    },
    () => state.store.localDocOutlines(state.question.group, uniqueIds, state.channelClearance),
  );
  const privateIds = privateHitSourceIds ?? new Set(
    [...state.evidence, ...state.evictedEvidence.values()]
      .filter(isPrivateEvidence)
      .map(item => item.id.split(':', 1)[0] ?? '')
      .filter(Boolean),
  );
  for (const outline of outlines) {
    if (privateIds.has(outline.sourceId)) {
      recordPrivateContextTexts(state, [outline.title, ...outline.sections.map(section => section.title)]);
    }
  }
  return outlines;
}

function recordPrivateMatches(
  state: TurnState,
  isPrivate: boolean,
  title: string,
  matches: readonly DocumentMatch[] | undefined,
): void {
  if (!isPrivate || !matches?.length) return;
  recordPrivateContextTexts(state, [title, ...matches.flatMap(match => [match.heading, match.snippet])]);
}

function setToolJsonFeedback(state: TurnState, result: TurnState['lastToolResult'], payload: Record<string, unknown>): { page?: UrlReadEvidence } {
  state.lastToolResult = result;
  state.feedback = { code: 'tool-result', message: JSON.stringify(payload) };
  return {};
}

function handleSkippedLocalRead(
  state: TurnState,
  action: Extract<AgentToolAction, { kind: 'read-local-source' }>,
  doc: { sourceId: string; title: string; text: string; visibility: SourceVisibility },
  offset: number,
  sliceEnd: number,
  passage: { matched?: boolean; noMatchAfterOffset?: boolean },
  matches: DocumentMatch[] | undefined,
): boolean {
  const remainingBefore = Math.max(0, SEARCH_BUDGET.localSourceReads - state.localSourceReads.count);
  const alreadyCovered = isRangeCovered(state.localSourceReads.ranges, doc.sourceId, offset, sliceEnd);
  if (action.find && passage.matched === false && (passage.noMatchAfterOffset || alreadyCovered)) {
    recordPrivateMatches(state, doc.visibility === 'private', doc.title, matches);
    const unreadRanges = computeUnreadRanges(state.localSourceReads.ranges, doc.sourceId, doc.text.length);
    setToolJsonFeedback(state, 'empty', {
      status: 'no-match',
      sourceId: doc.sourceId,
      title: doc.title,
      find: action.find,
      textLength: doc.text.length,
      remainingLocalSourceReads: remainingBefore,
      ...(matches?.length ? { matches } : {}),
      ...(unreadRanges.length > 0 ? { unreadRanges } : {}),
    });
    return true;
  }
  if (!alreadyCovered) return false;
  recordPrivateMatches(state, doc.visibility === 'private', doc.title, matches);
  const unreadRanges = computeUnreadRanges(state.localSourceReads.ranges, doc.sourceId, doc.text.length);
  setToolJsonFeedback(state, 'denied', {
    status: 'already-covered',
    sourceId: doc.sourceId,
    title: doc.title,
    offset,
    end: sliceEnd,
    textLength: doc.text.length,
    remainingLocalSourceReads: remainingBefore,
    ...(matches?.length ? { matches } : {}),
    ...(unreadRanges.length > 0 ? { unreadRanges } : {}),
    hint: '该区间已在本轮读取，请改用未读 offset、其他 find/focus 关键词或并行读取其他文档。',
  });
  return true;
}

export function runReadLocalSource(
  state: TurnState,
  action: Extract<AgentToolAction, { kind: 'read-local-source' }>,
): { page?: UrlReadEvidence } {
  if (state.localSourceReads.count >= SEARCH_BUDGET.localSourceReads) {
    state.lastToolResult = 'budget-exhausted';
    state.feedback = {
      code: 'tool-result',
      message: `本轮本地文档读取次数已达上限（${SEARCH_BUDGET.localSourceReads} 次），请依据已读取内容作答或澄清。`,
    };
    return {};
  }

  const started = performance.now();
  const resolved = captureRetrieve(
    {
      target: 'resolve-local-source',
      group: state.question.group,
      source: action.source,
      ...(state.channelClearance !== 'private' ? { clearance: state.channelClearance } : {}),
    },
    () => state.store.resolveReadableSource(state.question.group, action.source, state.channelClearance),
  );

  if (resolved.kind === 'not-found' || resolved.kind === 'ambiguous') {
    return setToolJsonFeedback(
      state,
      'empty',
      resolved.kind === 'not-found'
        ? { status: 'not-found', source: action.source }
        : { status: 'ambiguous', candidates: resolved.candidates },
    );
  }

  const doc = captureRetrieve(
    {
      target: 'read-local-source',
      group: state.question.group,
      sourceId: resolved.sourceId,
      ...(state.channelClearance !== 'private' ? { clearance: state.channelClearance } : {}),
    },
    () => state.store.readLocalSourceDocument(state.question.group, resolved.sourceId, state.channelClearance),
  );
  if (!doc) return setToolJsonFeedback(state, 'empty', { status: 'not-found', source: action.source });

  const segmentChars = SEARCH_BUDGET.excerptChars;
  const { matches, passage } = selectLocalPassage(doc.text, doc.sections, action, segmentChars, state.localSourceReads.ranges, doc.sourceId);
  const offset = passage.offset;
  if (offset >= doc.text.length) {
    return setToolJsonFeedback(state, 'empty', { status: 'empty', code: 'offset-out-of-range', textLength: doc.text.length });
  }

  const sliceEnd = Math.min(doc.text.length, offset + segmentChars);
  if (handleSkippedLocalRead(state, action, doc, offset, sliceEnd, passage, matches)) return {};

  state.localSourceReads.count++;
  const readKey = JSON.stringify([resolved.sourceId, action.offset ?? 0, action.focus ?? '', action.find ?? '']);
  state.localSourceReads.keys.add(readKey);
  state.localSourceReads.keys.add(JSON.stringify([resolved.sourceId, offset, '', '']));
  recordReadRange(state.localSourceReads.ranges, doc.sourceId, offset, sliceEnd);
  if (!state.toolsUsed.includes('read-local-source')) state.toolsUsed.push('read-local-source');

  const sliceText = doc.text.slice(offset, sliceEnd);
  const end = offset + sliceText.length;
  const evidence: Evidence = {
    id: `${doc.sourceId}:read:${offset}`,
    title: doc.title,
    locator: passage.heading ? `${passage.heading} · ${offset}-${end}` : `${offset}-${end}`,
    text: sliceText,
    kind: doc.kind,
    visibility: doc.visibility,
    ...(doc.url ? { url: doc.url } : {}),
    ...(doc.origin ? { origin: doc.origin } : {}),
  };

  state.evidence = addEvidence(state, [evidence]);
  const seenSourceIds = new Set(state.evidence.filter(e => e.kind === 'local').map(e => e.id.split(':', 1)[0] ?? '').filter(Boolean));
  const linkedSources = collectNeighborLinks(state, [doc.sourceId], seenSourceIds);
  state.trace('retrieval', 'ok', started, [evidence.id]);
  const isFullyReadOnFirstPass = !doc.truncated && offset === 0 && end >= doc.text.length;
  const emitSections = !isFullyReadOnFirstPass && !state.localSourceReads.seenTocs.has(doc.sourceId);
  state.localSourceReads.seenTocs.add(doc.sourceId);
  const unreadRanges = computeUnreadRanges(state.localSourceReads.ranges, doc.sourceId, doc.text.length);
  const annotatedMatches = matches?.map(m => (m.offset >= offset && m.offset < end ? { ...m, inSlice: true } : m));
  const sectionIndex = emitSections ? buildSectionIndex(doc.text, doc.sections, SEARCH_BUDGET.tocSectionsLimit) : undefined;
  if (doc.visibility === 'private') {
    if (sectionIndex?.length) {
      recordPrivateContextTexts(state, sectionIndex.flatMap(section => [section.title, section.summary]));
    }
    recordPrivateMatches(state, true, doc.title, annotatedMatches);
  }

  return setToolJsonFeedback(state, 'evidence', {
    status: 'ok',
    sourceId: doc.sourceId,
    title: doc.title,
    offset,
    ...(end < doc.text.length ? { nextOffset: end } : {}),
    textLength: doc.text.length,
    truncated: doc.truncated,
    remainingLocalSourceReads: Math.max(0, SEARCH_BUDGET.localSourceReads - state.localSourceReads.count),
    ...(passage.matched !== undefined ? { focusMatched: passage.matched } : {}),
    ...(sectionIndex ? { sections: sectionIndex } : {}),
    ...(annotatedMatches ? { matches: annotatedMatches } : {}),
    ...(unreadRanges.length > 0 ? { unreadRanges } : {}),
    ...(linkedSources.length > 0 ? { linkedSources } : {}),
  });
}
