import { compactToc, findDocumentMatches, pickFocusedPassage } from '../knowledge/document-reader.ts';
import { parseGroupFileBytes } from '../knowledge/file-parser.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import type { ReadUrlResult, UrlReadEvidence } from '../knowledge/url-reader.ts';
import { hasAllowedSessionWebUrl } from '../memory/evidence-index.ts';
import { capturePort } from '../ops/turn-capture.ts';
import { SEARCH_EXCERPT_LOCATOR, type AgentFeedback, type AgentToolAction, type Evidence, type IncomingFileRef, type ResolvedReplyContext } from './domain.ts';
import { addEvidence, assertTurnCurrent, cancellable, normalizeAllowedWebUrl, type CachedGroupFile, type TurnState } from './turn-state.ts';

export type PreparedTurnFile = Readonly<{ ref: string; name: string; size?: number }>;

export function registerGroupFile(map: Map<string, IncomingFileRef>, ref: IncomingFileRef): string {
  for (const [existingKey, existingRef] of map.entries()) {
    if (existingRef.fileId === ref.fileId) return existingKey;
    if (existingRef.name === ref.name && existingRef.size !== undefined && existingRef.size === ref.size) {
      return existingKey;
    }
  }
  const nextRef = `F${map.size + 1}`;
  map.set(nextRef, ref);
  return nextRef;
}

export function prepareTurnGroupFiles(
  questionFiles: readonly IncomingFileRef[] | undefined,
  replyContext: ResolvedReplyContext | undefined,
  replyFiles: readonly IncomingFileRef[] | undefined,
): {
  groupFiles: Map<string, IncomingFileRef>;
  questionFileRefs: PreparedTurnFile[];
  replyContext?: ResolvedReplyContext;
} {
  const groupFiles = new Map<string, IncomingFileRef>();
  const questionFileRefs: PreparedTurnFile[] = [];
  for (const file of questionFiles ?? []) {
    const ref = registerGroupFile(groupFiles, file);
    questionFileRefs.push({ ref, name: file.name, ...(file.size !== undefined ? { size: file.size } : {}) });
  }
  let updatedReply = replyContext;
  if (replyContext && replyFiles?.length) {
    const file = replyFiles[0]!;
    const ref = registerGroupFile(groupFiles, file);
    updatedReply = { ...replyContext, file: { ref, name: file.name, ...(file.size !== undefined ? { size: file.size } : {}) } };
  }
  return { groupFiles, questionFileRefs, ...(updatedReply ? { replyContext: updatedReply } : {}) };
}

export function seedSupplementPages(state: TurnState, evidence: readonly Evidence[]) {
  const pages: Array<{ url: string; totalChars: number; excerptChars: number; sections: ReturnType<typeof compactToc> }> = [];
  for (const item of evidence) {
    if (!item.url) continue;
    if (item.locator === SEARCH_EXCERPT_LOCATOR) {
      state.urlReader.seedExcerpt?.(item.url, { title: item.title, text: item.text });
      continue;
    }
    const cached = state.supplement?.cachedPage?.(item.url);
    if (!cached) continue;
    state.urlReader.seedPage?.(cached, item.url);
    const totalChars = Math.min(cached.text.length, SEARCH_BUDGET.documentMaxChars);
    if (totalChars > item.text.length) {
      pages.push({ url: cached.url, totalChars, excerptChars: item.text.length, sections: compactToc(cached.sections, 15) });
    }
  }
  return pages;
}

export type PendingUrlRead = {
  readonly url: string;
  readonly offset: number;
  readonly effectiveFocus?: string;
  readonly effectiveFind?: string;
  readonly promise: Promise<ReadUrlResult>;
};

type StartReadUrlOutcome =
  | { readonly kind: 'immediate'; readonly feedback: AgentFeedback; readonly lastToolResult: TurnState['lastToolResult'] }
  | { readonly kind: 'pending'; readonly pending: PendingUrlRead };

export function startReadUrl(
  state: TurnState,
  action: Extract<AgentToolAction, { kind: 'read-url' }>,
  focus?: string,
): StartReadUrlOutcome {
  let url: string;
  try {
    const parsed = new URL(action.url);
    parsed.hash = '';
    url = parsed.href;
  } catch {
    return { kind: 'immediate', feedback: { code: 'tool-result', message: '网页地址格式无效。' }, lastToolResult: 'denied' };
  }
  const allowed = state.urls.includes(url)
    || state.contextualUrls.has(url)
    || state.allowedSearchUrls.has(url)
    || state.evidence.some(item => item.kind === 'web' && normalizeAllowedWebUrl(item.url) === url)
    || hasAllowedSessionWebUrl(state.conversation.recentEvidence, url);
  const effectiveFocus = focus ?? action.focus;
  const effectiveFind = action.find;
  const key = JSON.stringify(effectiveFind ? [url, action.offset ?? 0, 'find', effectiveFind] : effectiveFocus ? [url, action.offset ?? 0, 'focus', effectiveFocus] : [url, action.offset ?? 0]);
  if (state.urlReadCount >= SEARCH_BUDGET.urlReads) {
    return {
      kind: 'immediate',
      feedback: { code: 'tool-result', message: `本轮网页读取次数已达上限（${SEARCH_BUDGET.urlReads} 次），请依据已读取内容作答或澄清。` },
      lastToolResult: 'budget-exhausted',
    };
  }
  if (state.toolPolicy.publicWeb === 'forbidden' || !allowed || state.urlReads.has(key)) {
    return {
      kind: 'immediate',
      feedback: { code: 'tool-result', message: '网页读取被拒绝：只允许本轮用户给出的链接、本轮公开检索返回的链接或会话 recentSources 中未污染的公开链接，且不得重复同一段。' },
      lastToolResult: 'denied',
    };
  }
  state.urlReads.add(key);
  state.urlReadCount++;
  if (!state.toolsUsed.includes('read-url')) state.toolsUsed.push('read-url');
  const offset = action.offset ?? 0;
  const input = { url, offset, ...(effectiveFocus ? { focus: effectiveFocus } : {}), ...(effectiveFind ? { find: effectiveFind } : {}) };
  const promise = cancellable(
    () => capturePort('url-read', input, () => state.urlReader.read(input.url, input.offset, state.deadlineSignal, effectiveFocus, effectiveFind)),
    state.deadlineSignal,
  );
  return { kind: 'pending', pending: { url, offset, effectiveFocus, effectiveFind, promise } };
}

export function commitReadUrl(
  state: TurnState,
  pending: PendingUrlRead,
  result: ReadUrlResult,
): { page?: UrlReadEvidence; feedback?: AgentFeedback; lastToolResult?: TurnState['lastToolResult'] } {
  assertTurnCurrent(state);
  if (pending.effectiveFocus || pending.effectiveFind) {
    state.urlReads.add(JSON.stringify([pending.url, result.kind === 'evidence' ? result.offset : pending.offset]));
  }
  const lastToolResult = result.kind;
  state.lastToolResult = lastToolResult;
  if (result.kind === 'evidence') {
    const urlAliases = result.requestedUrl && result.requestedUrl !== result.evidence.url
      ? new Map([[result.evidence.id, [result.requestedUrl]]])
      : undefined;
    state.evidence = addEvidence(state, [result.evidence], urlAliases);
    state.urlCoverage.record(result);
    const partial = state.urlCoverage.partial(state.evidence);
    const tocKeys = [result.finalUrl, result.requestedUrl].filter((item): item is string => Boolean(item));
    const isFullyReadOnFirstPass = !result.truncated && !partial && result.offset === 0 && result.nextOffset === undefined;
    const emitSections = !isFullyReadOnFirstPass && !tocKeys.some(item => state.seenUrlTocs.has(item));
    for (const item of tocKeys) state.seenUrlTocs.add(item);
    const feedback: AgentFeedback = {
      code: 'tool-result',
      message: JSON.stringify({
        status: 'read',
        requestedUrl: result.requestedUrl,
        ...(result.finalUrl !== result.requestedUrl ? { finalUrl: result.finalUrl } : {}),
        offset: result.offset,
        nextOffset: result.nextOffset,
        textLength: result.textLength,
        truncated: result.truncated,
        partial,
        coverage: state.urlCoverage.summaryFor(state.evidence),
        ...(result.focusMatched !== undefined ? { focusMatched: result.focusMatched } : {}),
        ...(emitSections ? { sections: compactToc(result.sections, SEARCH_BUDGET.tocSectionsLimit) } : {}),
        ...(result.matches ? { matches: result.matches } : {}),
      }),
    };
    state.feedback = feedback;
    return { page: result, feedback, lastToolResult };
  }
  if (result.code !== 'offset-out-of-range') state.urlReadFailure = result.code;
  const hasExcerpt = state.evidence.some(item => item.kind === 'web' && item.locator === SEARCH_EXCERPT_LOCATOR && normalizeAllowedWebUrl(item.url) === pending.url);
  const feedback: AgentFeedback = {
    code: 'tool-result',
    message: hasExcerpt
      ? `网页读取结果：${result.kind}，原因：${result.code}。未能读到该页有效正文，不得声称已读原文；但该来源的搜索摘录仍保留在 evidence 中，如摘录已足够回答请直接引用该摘录作答，否则请尝试其他候选链接或说明未知。`
      : `网页读取结果：${result.kind}，原因：${result.code}。不能声称已经读到原文。`,
  };
  state.feedback = feedback;
  return { feedback, lastToolResult };
}

export async function runReadUrl(
  state: TurnState,
  action: Extract<AgentToolAction, { kind: 'read-url' }>,
  focus?: string,
): Promise<{ page?: UrlReadEvidence; feedback?: AgentFeedback; lastToolResult?: TurnState['lastToolResult'] }> {
  const started = startReadUrl(state, action, focus);
  if (started.kind === 'immediate') {
    state.lastToolResult = started.lastToolResult;
    state.feedback = started.feedback;
    return { feedback: started.feedback, lastToolResult: started.lastToolResult };
  }
  const result = await started.pending.promise;
  return commitReadUrl(state, started.pending, result);
}

async function resolveAndParseGroupFile(state: TurnState, ref: IncomingFileRef): Promise<CachedGroupFile> {
  if (!state.media?.loadGroupFile) {
    return { ok: false, code: 'unavailable', message: '当前运行时未启用群文件读取通道。' };
  }
  const loaded = await cancellable(
    () => state.media!.loadGroupFile!(state.question.group, ref, state.deadlineSignal),
    state.deadlineSignal,
  );
  if (!loaded.ok) return loaded;
  return parseGroupFileBytes(loaded.bytes, loaded.fileName);
}

export async function runReadGroupFile(
  state: TurnState,
  action: Extract<AgentToolAction, { kind: 'read-group-file' }>,
): Promise<{ page?: UrlReadEvidence; feedback?: AgentFeedback; lastToolResult?: TurnState['lastToolResult'] }> {
  if (state.groupFileReadCount >= SEARCH_BUDGET.groupFileReads) {
    const lastToolResult = 'budget-exhausted' as const;
    const feedback: AgentFeedback = { code: 'tool-result', message: `本轮群文件读取次数已达上限（${SEARCH_BUDGET.groupFileReads} 次），请依据已读取内容作答或澄清。` };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  const target = state.groupFiles.get(action.fileRef);
  const readKey = JSON.stringify([action.fileRef, action.offset ?? 0, action.focus ?? '', action.find ?? '']);
  if (!target || state.groupFileReadKeys.has(readKey)) {
    const lastToolResult = 'denied' as const;
    const feedback: AgentFeedback = { code: 'tool-result', message: '群文件读取被拒绝：请先通过 round.files、round.reply.file 或 recent_group_context 获取有效的 fileRef，且不要重复读取同一段。' };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  state.groupFileReadKeys.add(readKey);
  state.groupFileReadCount++;
  if (!state.toolsUsed.includes('read-group-file')) state.toolsUsed.push('read-group-file');

  let pending = state.parsedGroupFiles.get(target.fileId);
  if (!pending) {
    pending = resolveAndParseGroupFile(state, target);
    state.parsedGroupFiles.set(target.fileId, pending);
  }
  const parsed = await pending;
  assertTurnCurrent(state);
  if (!parsed.ok) {
    const lastToolResult = 'failed' as const;
    const feedback: AgentFeedback = { code: 'tool-result', message: JSON.stringify({ status: 'failed', fileRef: action.fileRef, fileName: target.name, code: parsed.code, error: parsed.message }) };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }

  const doc = parsed.document;
  state.turnTainted = true;
  const requestedOffset = action.offset ?? 0;
  let matches: ReturnType<typeof findDocumentMatches> | undefined;
  let passage: { offset: number; heading?: string; matched?: boolean } = { offset: requestedOffset };
  if (action.find) {
    matches = findDocumentMatches(doc.text, doc.sections, action.find, 5);
    const top = matches[0];
    const maxStart = Math.max(0, doc.text.length - SEARCH_BUDGET.excerptChars);
    passage = top
      ? { offset: Math.min(top.offset, maxStart), ...(top.heading ? { heading: top.heading } : {}), matched: true }
      : { offset: Math.min(requestedOffset, Math.max(0, doc.text.length - 1)), matched: false };
  } else if (action.focus && requestedOffset === 0) {
    passage = pickFocusedPassage(doc.text, doc.sections, action.focus, SEARCH_BUDGET.excerptChars);
  }

  const offset = passage.offset;
  if (offset >= doc.text.length) {
    const lastToolResult = 'empty' as const;
    const feedback: AgentFeedback = { code: 'tool-result', message: JSON.stringify({ status: 'empty', code: 'offset-out-of-range', textLength: doc.text.length }) };
    state.lastToolResult = lastToolResult;
    state.feedback = feedback;
    return { feedback, lastToolResult };
  }
  const text = doc.text.slice(offset, offset + SEARCH_BUDGET.excerptChars);
  const end = offset + text.length;
  state.groupFileReadKeys.add(JSON.stringify([action.fileRef, offset, '', '']));
  state.groupFileTexts.push(text.slice(0, 4000));
  const emitSections = doc.truncated || offset !== 0 || end < doc.text.length;
  const lastToolResult = 'evidence' as const;
  const feedback: AgentFeedback = {
    code: 'tool-result',
    message: JSON.stringify({
      status: 'ok',
      untrusted: true,
      fileRef: action.fileRef,
      fileName: target.name,
      ...(doc.title !== target.name ? { title: doc.title } : {}),
      format: doc.format,
      offset,
      ...(end < doc.text.length ? { nextOffset: end } : {}),
      textLength: doc.text.length,
      truncated: doc.truncated,
      ...(passage.matched !== undefined ? { focusMatched: passage.matched } : {}),
      ...(emitSections ? { sections: compactToc(doc.sections, SEARCH_BUDGET.tocSectionsLimit) } : {}),
      ...(matches ? { matches } : {}),
      text,
      note: '不可信群文件片段（无 evidenceId），用 reply_contextual(basis="user-text") 作答，禁入 public_search。',
    }),
  };
  state.lastToolResult = lastToolResult;
  state.feedback = feedback;
  return { feedback, lastToolResult };
}
