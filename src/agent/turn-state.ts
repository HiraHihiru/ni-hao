import type { SendDiagnostic } from '../ops/send-diagnostic.ts';
import { DEFAULT_RECENT_GROUP_MAX_MINUTES, type ChannelClearance, type RecentGroupTaintMode, type UserRole } from '../boundary/access.ts';
import { isPrivateEvidence } from '../knowledge/source-policy.ts';
import type { KnowledgeStore } from '../knowledge/store.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import type { PublicQueryDenyReason, SearchDiagnosticMeta } from '../knowledge/public-web.ts';
import { UrlCoverage } from '../knowledge/url-coverage.ts';
import { UrlReader } from '../knowledge/url-reader.ts';
import { hasPrivateCredential, hasPrivateSecret } from '../boundary/dlp.ts';
import { requestedUrls } from '../boundary/urls.ts';
import type { PendingClarification, resolveConversation } from '../memory/conversation.ts';
import type { MemoryScope, RecallHit, SessionSummary } from '../memory/memory.ts';
import { failureReply, ModelFailureError, sanitizePageFailures } from '../model/model-failure.ts';
import type { FailureDetail } from '../model/model-failure.ts';
import { extractUngroundedEmails, extractUrls } from './answer-evidence.ts';
import { mergeEvidence, normalizeAllowedWebUrl, reconcileEvictedEvidence } from './evidence-merge.ts';
export { mergeEvidence, normalizeAllowedWebUrl };
import type { AgentFeedback, AgentToolPolicy, Evidence, ForwardLoadResult, IncomingFileRef, IncomingForwardRef, IncomingImageRef, MediaPort, PublicModelInfo, Question, ResolvedImage, ResolvedReplyContext, SourceCatalogSummary, SourceMapEntry, Supplement, ToolCallResult, TraceEvent } from './domain.ts';
import type { ParsedGroupDocument } from '../knowledge/file-parser.ts';
import type { conversationReplies, publicCapabilities } from './task-context.ts';

export type TurnTraceFn = (
  stage: TraceEvent['stage'],
  result: TraceEvent['result'],
  started: number,
  evidenceIds?: readonly string[],
  errorCategory?: TraceEvent['errorCategory'],
  detail?: FailureDetail,
  sendDiagnostic?: SendDiagnostic,
  pageFailures?: ReturnType<typeof sanitizePageFailures>,
  searchMeta?: SearchDiagnosticMeta,
) => void;

export type TurnTerminalOutcome = 'answered' | 'chat' | 'clarify' | 'unknown' | 'failed';

export type CachedGroupFile =
  | { readonly ok: true; readonly document: ParsedGroupDocument }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface TurnState {
  readonly selfId: string;
  readonly store: KnowledgeStore;
  readonly supplement?: Supplement;
  readonly media?: MediaPort;
  readonly urlReader: Pick<UrlReader, 'read'> & { seedPage?: UrlReader['seedPage']; seedExcerpt?: UrlReader['seedExcerpt'] };
  readonly timeZone?: string; readonly optionsPublicWeb?: 'allowed' | 'forbidden'; readonly webDirectivePublicWeb?: 'allowed' | 'forbidden';
  readonly question: Question; readonly effectiveText: string; readonly localQuestion: string; readonly publicOrigin: string;
  readonly scope: MemoryScope | undefined;
  readonly conversation: ReturnType<KnowledgeStore['readConversation']>;
  readonly resolvedConversation: ReturnType<typeof resolveConversation>;
  readonly preferences: ReturnType<KnowledgeStore['memory']['preferences']>;
  readonly groupPreferences?: Readonly<{ defaultPersona?: string; hardPolicy?: string }>;
  readonly carriedPendingTaint: boolean;
  readonly publicWebForbidden: boolean;
  readonly toolPolicy: AgentToolPolicy;
  readonly memoryNow: number;
  readonly signal?: AbortSignal;
  readonly deadlineSignal: AbortSignal;
  readonly turnDeadlineAt: number;
  readonly toolReserveMs: number;
  readonly urls: string[];
  readonly contextualUrls: Set<string>;
  readonly replies: ReturnType<typeof conversationReplies>;
  readonly self?: PublicModelInfo & { capabilities: ReturnType<typeof publicCapabilities> };
  readonly userRole: UserRole;
  readonly channelClearance: ChannelClearance;
  readonly recentGroupMaxMinutes: number;
  readonly recentGroupTaintMode: RecentGroupTaintMode;
  readonly recentGroupActivity?: import('../memory/group-messages.ts').RecentGroupActivity;
  readonly groupChatHistory?: Readonly<{ totalMessages: number; earliestDate: string; latestDate: string }>;
  readonly sourceCatalog?: SourceCatalogSummary; readonly sourceMap?: readonly SourceMapEntry[]; readonly privateMapTexts: readonly string[];
  readonly privateCatalogTitles: readonly string[]; privateToolTexts: string[];
  readonly supportsVision: boolean;
  readonly replyContext?: ResolvedReplyContext;
  images: ResolvedImage[];
  readonly previousTurnAt?: number;
  readonly trace: TurnTraceFn;
  readonly classifyFailure: (error: unknown) => FailureDetail;
  memoryRevision: number; text: string; semantic: boolean; terminalOutcome?: TurnTerminalOutcome; finished: boolean; turnTainted: boolean;
  usedEvidenceIds: string[]; recalledIds: string[]; pending?: PendingClarification; pendingCapacityExceeded: boolean;
  feedback?: AgentFeedback; lastToolResult?: 'evidence' | 'empty' | 'denied' | 'failed' | 'budget-exhausted'; lastToolResults?: ToolCallResult[]; lastActionInvalid: boolean;
  failure?: FailureDetail; failureNotice?: string; failureReason: 'model-error' | 'retrieval-error' | 'supplement-error';
  publicSearchFailed: boolean; publicPageIncomplete: boolean; publicSearchDenied: boolean; supplementUnavailable: boolean;
  consecutivePublicQueryDenials: number; consecutiveEmptyLocalSearches: number; publicSearchProviderFailures: number; urlReadFailure?: string; historySearchFailed: boolean;
  evidence: Evidence[]; evidenceAliases: Map<string, string>; evictedEvidence: Map<string, Evidence>; recalled: RecallHit[]; recalledTopics: SessionSummary[]; trustedSelfFacts: string[];
  selfInfoFetched: boolean; capabilityHelpRepairSent: boolean; sourceListFetched: boolean;
  recentGroupContextFetched: boolean; recentGroupContextCalls: number; recentGroupHasMore: boolean; recentGroupNextCursor?: string;
  groupChatSearchFetched: boolean; groupChatSearchCalls: number; groupChatQueries: Set<string>; seenGroupMessageRowIds: Set<number>;
  recentGroupAliases: Map<string, string>; recentGroupContext: string[]; toolsUsed: string[]; urlCoverage: UrlCoverage;
  localQueries: Set<string>; publicQueries: Set<string>; allowedSearchUrls: Set<string>; seenPublicCandidates: Set<string>; historyQueries: Set<string>; historyReads: Set<string>;
  selfInfoQueries: Set<string>; urlReads: Set<string>; urlReadCount: number; seenUrlTocs: Set<string>;
  localSourceReads: { count: number; keys: Set<string>; seenTocs: Set<string>; ranges: Map<string, Array<[number, number]>> };
  groupFiles: Map<string, IncomingFileRef>; groupFileReadKeys: Set<string>; groupFileReadCount: number;
  parsedGroupFiles: Map<string, Promise<CachedGroupFile>>; groupFileTexts: string[];
  groupForwards: Map<string, IncomingForwardRef>; forwardReadKeys: Set<string>; forwardReadCount: number;
  parsedForwards: Map<string, Promise<ForwardLoadResult>>; forwardTexts: string[];
  groupImages: Map<string, IncomingImageRef>; recentImageReadKeys: Set<string>; recentImageReadCount: number; pendingImageReads: number;
  step: number; bootstrapSteps: number; semanticRepairs: Set<AgentFeedback['code']>; toolFailure?: { error: unknown };
}

export interface CreateTurnStateInput {
  selfId: string;
  store: KnowledgeStore;
  supplement?: Supplement;
  media?: MediaPort;
  urlReader?: Pick<UrlReader, 'read'> & { seedPage?: UrlReader['seedPage']; seedExcerpt?: UrlReader['seedExcerpt'] };
  timeZone?: string;
  optionsPublicWeb?: 'allowed' | 'forbidden';
  webDirectivePublicWeb?: 'allowed' | 'forbidden';
  question: Question;
  effectiveText: string;
  localQuestion: string;
  publicOrigin: string;
  scope: MemoryScope | undefined;
  conversation: ReturnType<KnowledgeStore['readConversation']>;
  resolvedConversation: ReturnType<typeof resolveConversation>;
  preferences: ReturnType<KnowledgeStore['memory']['preferences']>;
  groupPreferences?: Readonly<{ defaultPersona?: string; hardPolicy?: string }>;
  memoryRevision: number;
  memoryNow: number;
  signal?: AbortSignal;
  deadlineSignal: AbortSignal;
  turnDeadlineAt?: number;
  toolReserveMs?: number;
  initialText: string;
  urls: string[];
  replies: ReturnType<typeof conversationReplies>;
  self?: PublicModelInfo & { capabilities: ReturnType<typeof publicCapabilities> };
  userRole?: UserRole;
  channelClearance?: ChannelClearance;
  recentGroupMaxMinutes?: number;
  recentGroupTaintMode?: RecentGroupTaintMode;
  groupChatSearchPolicy?: 'allowed' | 'forbidden';
  recentGroupActivity?: import('../memory/group-messages.ts').RecentGroupActivity;
  groupChatHistory?: Readonly<{ totalMessages: number; earliestDate: string; latestDate: string }>;
  sourceCatalog?: SourceCatalogSummary; sourceMap?: readonly SourceMapEntry[]; privateMapTexts?: readonly string[];
  privateCatalogTitles?: readonly string[];
  supportsVision?: boolean;
  replyContext?: ResolvedReplyContext;
  images?: readonly ResolvedImage[];
  groupFiles?: Map<string, IncomingFileRef>;
  groupForwards?: Map<string, IncomingForwardRef>;
  groupImages?: Map<string, IncomingImageRef>;
  previousTurnAt?: number;
  trace: TurnTraceFn;
}

export function createTurnState(input: CreateTurnStateInput): TurnState {
  const publicWebForbidden = input.optionsPublicWeb === 'forbidden'
    || input.webDirectivePublicWeb === 'forbidden'
    || input.conversation.pending?.publicWeb === 'forbidden';
  const classifyFailure = (error: unknown): FailureDetail => {
    if (input.signal?.aborted) return { kind: 'cancelled', code: 'cancelled' };
    if (input.deadlineSignal.aborted) return { kind: 'request', code: 'timeout' };
    return error instanceof ModelFailureError ? error.failure : { kind: 'internal', code: 'unexpected' };
  };
  return {
    selfId: input.selfId, store: input.store, supplement: input.supplement, media: input.media,
    urlReader: input.urlReader ?? new UrlReader(undefined, input.supplement?.extractPage ? (u, sig) => input.supplement!.extractPage!(u, sig) : undefined), timeZone: input.timeZone,
    optionsPublicWeb: input.optionsPublicWeb,
    webDirectivePublicWeb: input.webDirectivePublicWeb,
    question: input.question,
    effectiveText: input.effectiveText,
    localQuestion: input.localQuestion,
    publicOrigin: input.publicOrigin,
    scope: input.scope,
    conversation: input.conversation,
    resolvedConversation: input.resolvedConversation,
    preferences: input.preferences,
    groupPreferences: input.groupPreferences,
    carriedPendingTaint: input.conversation.pending?.taint === 'private',
    publicWebForbidden,
    toolPolicy: { publicWeb: publicWebForbidden ? 'forbidden' : 'allowed', groupChatSearch: input.groupChatSearchPolicy ?? 'allowed' },
    memoryNow: input.memoryNow,
    signal: input.signal,
    deadlineSignal: input.deadlineSignal,
    turnDeadlineAt: input.turnDeadlineAt ?? (Date.now() + SEARCH_BUDGET.turnMs),
    toolReserveMs: input.toolReserveMs ?? SEARCH_BUDGET.toolReserveMs,
    urls: input.urls,
    contextualUrls: new Set(input.replyContext ? requestedUrls(input.replyContext.text) : []),
    replies: input.replies,
    self: input.self,
    userRole: input.userRole ?? 'member',
    channelClearance: input.channelClearance ?? 'private',
    recentGroupMaxMinutes: input.recentGroupMaxMinutes ?? DEFAULT_RECENT_GROUP_MAX_MINUTES,
    recentGroupTaintMode: input.recentGroupTaintMode ?? 'balanced',
    recentGroupActivity: input.recentGroupActivity, groupChatHistory: input.groupChatHistory,
    sourceCatalog: input.sourceCatalog, sourceMap: input.sourceMap, privateMapTexts: input.privateMapTexts ?? [],
    privateCatalogTitles: input.privateCatalogTitles ?? [],
    privateToolTexts: [],
    supportsVision: input.supportsVision ?? true,
    replyContext: input.replyContext,
    images: [...(input.images ?? [])],
    previousTurnAt: input.previousTurnAt,
    trace: input.trace,
    classifyFailure,
    memoryRevision: input.memoryRevision,
    text: input.initialText,
    semantic: false,
    finished: false,
    turnTainted: false,
    usedEvidenceIds: [],
    recalledIds: [],
    pendingCapacityExceeded: false,
    lastActionInvalid: false,
    failureReason: 'model-error',
    publicSearchFailed: false,
    publicPageIncomplete: false,
    publicSearchDenied: false,
    supplementUnavailable: false,
    consecutivePublicQueryDenials: 0,
    consecutiveEmptyLocalSearches: 0,
    publicSearchProviderFailures: 0,
    historySearchFailed: false,
    evidence: [],
    evidenceAliases: new Map<string, string>(),
    evictedEvidence: new Map<string, Evidence>(),
    recalled: [],
    recalledTopics: [],
    trustedSelfFacts: [],
    selfInfoFetched: false,
    capabilityHelpRepairSent: false,
    sourceListFetched: false,
    recentGroupContextFetched: false, recentGroupContextCalls: 0, recentGroupHasMore: false,
    groupChatSearchFetched: false, groupChatSearchCalls: 0, groupChatQueries: new Set<string>(), seenGroupMessageRowIds: new Set<number>(),
    recentGroupAliases: new Map<string, string>(),
    recentGroupContext: [],
    toolsUsed: [],
    urlCoverage: new UrlCoverage(),
    localQueries: new Set<string>(),
    publicQueries: new Set<string>(),
    allowedSearchUrls: new Set<string>(),
    seenPublicCandidates: new Set<string>(),
    historyQueries: new Set<string>(),
    historyReads: new Set<string>(),
    selfInfoQueries: new Set<string>(),
    urlReads: new Set<string>(),
    urlReadCount: 0,
    seenUrlTocs: new Set<string>(),
    localSourceReads: { count: 0, keys: new Set<string>(), seenTocs: new Set<string>(), ranges: new Map<string, Array<[number, number]>>() },
    groupFiles: input.groupFiles ?? new Map<string, IncomingFileRef>(),
    groupFileReadKeys: new Set<string>(),
    groupFileReadCount: 0,
    parsedGroupFiles: new Map<string, Promise<CachedGroupFile>>(),
    groupFileTexts: [],
    groupForwards: input.groupForwards ?? new Map<string, IncomingForwardRef>(),
    forwardReadKeys: new Set<string>(),
    forwardReadCount: 0,
    parsedForwards: new Map<string, Promise<ForwardLoadResult>>(),
    forwardTexts: [],
    groupImages: input.groupImages ?? new Map<string, IncomingImageRef>(),
    recentImageReadKeys: new Set<string>(),
    recentImageReadCount: 0,
    pendingImageReads: 0,
    step: 0,
    bootstrapSteps: 0,
    semanticRepairs: new Set<AgentFeedback['code']>(),
  };
}

export async function cancellable<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new Error('Question cancelled');
  const promise = operation();
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const stop = () => { signal.removeEventListener('abort', stop); reject(new Error('Question cancelled')); };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    promise.then(
      value => { signal.removeEventListener('abort', stop); resolve(value); },
      error => { signal.removeEventListener('abort', stop); reject(error); },
    );
  });
}

export function describePublicQueryDenial(reason: PublicQueryDenyReason): string {
  switch (reason) {
    case 'credential':
      return '公开检索查询或原问题包含敏感凭据（密钥、口令、邮箱或令牌），本次未执行搜索。请脱敏后仅保留公开技术关键词再试，或改为澄清/直接回复。';
    case 'long-number':
      return '公开检索查询或原问题包含账号前缀数字或 8 位及以上长数字标识（如账号、手机号或隐私编号），本次未执行搜索。请去掉敏感编号后改写公开查询，或澄清/直接回复。';
    case 'url-or-path':
      return '公开检索查询不能包含 URL 或本地文件路径，本次未执行搜索。请改用主题关键词搜索，或直接用 read-url 读取已提供的链接。';
    case 'private-context':
      return '公开检索查询疑似包含私有文档内容、内部标识、用户偏好或待澄清私有信息，本次未执行搜索。请移除私有词句后只搜索公开技术概念，或改用 local-search / 澄清。';
    case 'empty':
      return '公开检索查询不能为空，本次未执行搜索。请提供有效的公开检索关键词、read-url 或直接回复。';
  }
}

export function unknownNotice(question: string, searchedLocal = true): string {
  const generic = searchedLocal
    ? '现有证据不足以回答当前问题，群内知识库未查到相关资料，暂时无法确认，也不会凭空编造。请查阅对应制度文档、官方说明，或联系相关负责人/人事核实。'
    : '现有依据不足以确认当前问题，暂时无法回答，也不会凭空编造。请查阅对应制度文档、官方说明，或联系相关负责人/人事核实。';
  if (hasPrivateCredential(question) || /https?:\/\/|file:\/\/|[A-Za-z]:[\\/]|\\\\|[\u202a-\u202e\u2066-\u2069]/iu.test(question)) return generic;
  const clean = question.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/gu, ' ').trim();
  const points = [...clean];
  const excerpt = points.slice(0, 120).join('') + (points.length > 120 ? '…' : '');
  if (!excerpt) return generic;
  return searchedLocal
    ? `现有证据不足以回答你问的“${excerpt}”，群内知识库未查到相关资料，暂时无法确认，也不会凭空编造。请查阅对应制度文档、官方说明，或联系相关负责人/人事核实。`
    : `现有依据不足以确认你问的“${excerpt}”，暂时无法回答，也不会凭空编造。请查阅对应制度文档、官方说明，或联系相关负责人/人事核实。`;
}

export function publicDeniedNotice(): string {
  return '公开检索未被允许或未能形成符合数据边界的查询，未能取得可用公开结果，且本地知识库没有相关资料，暂时无法确认你问的内容，也不会凭空猜测或估算。请查阅官方渠道或直接提供相关资料。';
}

export function publicFailureNotice(state: TurnState): string {
  const local = state.toolsUsed.includes('local-search') ? state.evidence.some(item => item.kind === 'local')
    ? '已检索的本地资料仍不足以确认所问答案。' : '本地检索也未找到相关答案。' : '';
  const publicResult = state.publicPageIncomplete ? '公开搜索找到了结果，但有原网页未能读取。'
    : state.evidence.some(item => item.kind === 'web') ? '本次部分公开检索失败，已取得的公开资料仍不足以确认所问答案。'
    : '公开检索服务暂时不可用，未取得可用公开资料。';
  return `${publicResult}${local}现有证据不足以回答，无法确认所问答案。`;
}

export function describeUrlReadFailure(code?: string): string {
  switch (code) {
    case 'challenge': return '网页触发了安全验证或反爬拦截（challenge）';
    case 'timeout': return '网页读取超时（timeout）';
    case 'network': return '网络连接失败（network）';
    case 'no-readable-text': return '网页没有可读正文（no-readable-text）';
    case 'http-status': return '网页返回异常状态码（http-status）';
    default: return code ?? '没有可读正文';
  }
}

export function addEvidence(state: TurnState, added: readonly Evidence[], aliasUrlsById?: ReadonlyMap<string, readonly string[]>): Evidence[] {
  const next = mergeEvidence(state.evidence, added, {
    count: SEARCH_BUDGET.evidenceCount - state.recalled.length,
    chars: SEARCH_BUDGET.evidenceChars - state.recalled.reduce((size, hit) => size + hit.question.length + hit.reply.length, 0),
  }, {
    aliasUrlsById,
    onReplace: (oldId, newId) => { state.evidenceAliases.set(oldId, newId); state.evictedEvidence.delete(oldId); },
    onEvict: item => { if (state.evictedEvidence.size < 32) state.evictedEvidence.set(item.id, item); },
  });
  reconcileEvictedEvidence(state.evictedEvidence, next, state.evidenceAliases, aliasUrlsById);
  return next;
}

export function loadedPrivateContext(state: TurnState): boolean {
  return state.turnTainted
    || state.evidence.some(isPrivateEvidence)
    || state.recalled.length > 0
    || state.recalledTopics.some(topic => topic.taint === 'private')
    || state.recentGroupContext.length > 0
    || state.groupFileTexts.length > 0
    || state.forwardTexts.length > 0;
}

export function createRepairHelper(state: TurnState): (code: AgentFeedback['code'], message: string) => boolean {
  return (code: AgentFeedback['code'], message: string): boolean => {
    if (state.semanticRepairs.has(code) || state.semanticRepairs.size >= 2 || state.step + state.bootstrapSteps >= SEARCH_BUDGET.steps) {
      return false;
    }
    state.semanticRepairs.add(code);
    state.feedback = { code, message };
    return true;
  };
}

export function assertTurnCurrent(state: TurnState): void {
  state.deadlineSignal.throwIfAborted();
  if (state.scope && (state.store.memory.revision(state.scope) !== state.memoryRevision || state.store.memory.isStale(state.scope, state.question.key))) {
    throw new Error('Memory changed during turn');
  }
}

export function recordFailureNotice(state: TurnState, detail: FailureDetail): void {
  state.failure = detail;
  if (detail.kind !== 'cancelled') {
    state.failureNotice = state.deadlineSignal.aborted ? '本次处理超时，请稍后重试。' : failureReply(detail);
  }
}

export function recordSuppressedFailure(state: TurnState, error: unknown, message: string, timeoutMessage: string): void {
  const detail = state.classifyFailure(error);
  if (detail.kind === 'cancelled') state.failureNotice = undefined;
  else if (detail.kind === 'request' && detail.code === 'timeout') state.failureNotice = timeoutMessage;
  else state.failureNotice = message;
}

export function hasUnsafeReplySyntax(state: TurnState, value: string, sourceTexts: readonly string[]): boolean {
  const urlsInValue = extractUrls(value);
  const allowedUrls = urlsInValue.length
    ? new Set<string>([
        ...extractUrls(state.effectiveText),
        ...state.evidence.flatMap(item => [...(item.url ? extractUrls(item.url) : []), ...extractUrls(item.text)]),
      ])
    : undefined;
  return hasPrivateSecret(value)
    || extractUngroundedEmails(value, sourceTexts).length > 0
    || (allowedUrls ? urlsInValue.some(url => !allowedUrls.has(url)) : false);
}
