import { compactToc, findDocumentMatches, pickFocusedPassage } from '../knowledge/document-reader.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import type { UrlReadEvidence } from '../knowledge/url-reader.ts';
import { captureRetrieve } from '../ops/turn-capture.ts';
import type { AgentToolAction, Evidence } from './domain.ts';
import { addEvidence, type TurnState } from './turn-state.ts';

function selectLocalPassage(
  docText: string,
  sections: readonly { title: string; offset: number }[],
  action: Extract<AgentToolAction, { kind: 'read-local-source' }>,
  segmentChars: number,
) {
  const requestedOffset = action.offset ?? 0;
  let matches: ReturnType<typeof findDocumentMatches> | undefined;
  let passage: { offset: number; heading?: string; matched?: boolean } = { offset: requestedOffset };
  if (action.find) {
    matches = findDocumentMatches(docText, sections, action.find, 5);
    const top = matches[0];
    const maxStart = Math.max(0, docText.length - segmentChars);
    passage = top
      ? { offset: Math.min(top.offset, maxStart), ...(top.heading ? { heading: top.heading } : {}), matched: true }
      : { offset: Math.min(requestedOffset, Math.max(0, docText.length - 1)), matched: false };
  } else if (action.focus && requestedOffset === 0) {
    passage = pickFocusedPassage(docText, sections, action.focus, segmentChars as typeof SEARCH_BUDGET.excerptChars);
  }
  return { matches, passage };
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
    if (link.visibility === 'private' && !state.privateCatalogTitles.includes(link.title)) {
      (state.privateCatalogTitles as string[]).push(link.title);
    }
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
    state.lastToolResult = 'empty';
    state.feedback = {
      code: 'tool-result',
      message: JSON.stringify(
        resolved.kind === 'not-found'
          ? { status: 'not-found', source: action.source }
          : { status: 'ambiguous', candidates: resolved.candidates },
      ),
    };
    return {};
  }

  const readKey = JSON.stringify([resolved.sourceId, action.offset ?? 0, action.focus ?? '', action.find ?? '']);
  if (state.localSourceReads.keys.has(readKey)) {
    state.lastToolResult = 'denied';
    state.feedback = {
      code: 'tool-result',
      message: '该本地文档片段已读取，请勿重复读取同一段；请改用不同 offset、focus 或 find，或依据已有证据作答。',
    };
    return {};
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
  if (!doc) {
    state.lastToolResult = 'empty';
    state.feedback = { code: 'tool-result', message: JSON.stringify({ status: 'not-found', source: action.source }) };
    return {};
  }

  state.localSourceReads.count++;
  state.localSourceReads.keys.add(readKey);
  if (!state.toolsUsed.includes('read-local-source')) state.toolsUsed.push('read-local-source');

  const segmentChars = SEARCH_BUDGET.excerptChars;
  const { matches, passage } = selectLocalPassage(doc.text, doc.sections, action, segmentChars);
  const offset = passage.offset;
  if (offset >= doc.text.length) {
    state.lastToolResult = 'empty';
    state.feedback = {
      code: 'tool-result',
      message: JSON.stringify({ status: 'empty', code: 'offset-out-of-range', textLength: doc.text.length }),
    };
    return {};
  }

  const sliceText = doc.text.slice(offset, offset + segmentChars);
  const end = offset + sliceText.length;
  state.localSourceReads.keys.add(JSON.stringify([resolved.sourceId, offset, '', '']));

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
  state.lastToolResult = 'evidence';
  const isFullyReadOnFirstPass = !doc.truncated && offset === 0 && end >= doc.text.length;
  const emitSections = !isFullyReadOnFirstPass && !state.localSourceReads.seenTocs.has(doc.sourceId);
  state.localSourceReads.seenTocs.add(doc.sourceId);
  state.feedback = {
    code: 'tool-result',
    message: JSON.stringify({
      status: 'ok',
      sourceId: doc.sourceId,
      title: doc.title,
      offset,
      ...(end < doc.text.length ? { nextOffset: end } : {}),
      textLength: doc.text.length,
      truncated: doc.truncated,
      remainingLocalSourceReads: Math.max(0, SEARCH_BUDGET.localSourceReads - state.localSourceReads.count),
      ...(passage.matched !== undefined ? { focusMatched: passage.matched } : {}),
      ...(emitSections ? { sections: compactToc(doc.sections, SEARCH_BUDGET.tocSectionsLimit) } : {}),
      ...(matches ? { matches } : {}),
      ...(linkedSources.length > 0 ? { linkedSources } : {}),
    }),
  };
  return {};
}
