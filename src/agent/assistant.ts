import { sanitizeSendResultDiagnostic } from '../ops/send-diagnostic.ts';
import type { SendDiagnostic } from '../ops/send-diagnostic.ts';
import { captureManager, capturePort, captureRetrieve, observe, outcome, turnContext } from '../ops/turn-capture.ts';
import type { TurnCapture } from '../ops/turn-capture.ts';
import { agentActionSchema } from '../model/model-schema.ts';
import { boundedConversation, clarificationPending, conversationKey, confirmedConversation, resolveConversation } from '../memory/conversation.ts';
import type { PendingClarification } from '../memory/conversation.ts';
import type { AgentAction, AgentFeedback, AgentToolAction, AgentToolPolicy, AnswerModel, Evidence, GroupScope, Question, Supplement, Transport, TraceEvent, TurnResult } from './domain.ts';
import { SEARCH_EXCERPT_LOCATOR } from './domain.ts';
import { KnowledgeStore } from '../knowledge/store.ts';
import { parseGroupEvent } from '../onebot/onebot.ts';
import { extractUngroundedEmails, extractUrls, hasSafeContextualText, hasValidAnswerEvidence, hasValidReferences } from './answer-evidence.ts';
import { memoryScope, memorySnapshotSchema, parseMemoryCommand, renderMemoryResult } from '../memory/memory.ts';
import type { MemoryCommand, RecallHit } from '../memory/memory.ts';
import { modelUsageContext } from '../model/model-usage.ts';
import { modelProgressContext } from '../model/model-progress.ts';
import { routeHistory } from '../memory/history-browser.ts';
import { PromptTurn } from './prompt-context.ts';
import { hasPrivateCredential, hasPrivateSecret } from '../boundary/dlp.ts';
import { SafePublicQuery } from '../knowledge/public-web.ts';
import type { PublicQueryDenyReason } from '../knowledge/public-web.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import { failureReply, ModelFailureError, sanitizeFailure, sanitizePageFailures } from '../model/model-failure.ts';
import type { FailureDetail } from '../model/model-failure.ts';
import { overviewOffsets, UrlReader } from '../knowledge/url-reader.ts';
import type { UrlReadEvidence } from '../knowledge/url-reader.ts';
import { UrlCoverage } from '../knowledge/url-coverage.ts';
import { asSlashCommand, parseHelpCommand, parseWebDirective } from '../boundary/slash-command.ts';
import { requestedUrls } from '../boundary/urls.ts';
import { publicCapabilities, renderCapabilities, renderPublicInfo, renderPreferences, conversationReplies, canDiscussReply } from './task-context.ts';
import { formatReplyText } from './reply-text.ts';
import { formatModelBody, renderAnswer, renderClarify, renderRecalled } from './reply-assembly.ts';

interface AssistantOptions {
  store: KnowledgeStore;
  model: AnswerModel;
  transport: Transport;
  groups: ReadonlySet<GroupScope>;
  selfId: string;
  publicWeb?: 'allowed' | 'forbidden';
  supplement?: Supplement;
  turnTimeoutMs?: number;
  urlReader?: Pick<UrlReader, 'read'>;
  now?: () => number;
  timeZone?: string;
  rateLimit?: { maxRequests: number; windowMs: number };
}

async function cancellable<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new Error('Question cancelled');
  const promise = operation();
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const stop = () => { signal.removeEventListener('abort', stop); reject(new Error('Question cancelled')); };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    promise.then(value => { signal.removeEventListener('abort', stop); resolve(value); }, error => { signal.removeEventListener('abort', stop); reject(error); });
  });
}

function describePublicQueryDenial(reason: PublicQueryDenyReason): string {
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

function unknownNotice(question: string, searchedLocal = true): string {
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

function publicDeniedNotice(): string {
  return '公开检索未被允许或未能形成符合数据边界的查询，未能取得可用公开结果，且本地知识库没有相关资料，暂时无法确认你问的内容，也不会凭空猜测或估算。请查阅官方渠道或直接提供相关资料。';
}

function describeUrlReadFailure(code?: string): string {
  switch (code) {
    case 'challenge': return '网页触发了安全验证或反爬拦截（challenge）';
    case 'timeout': return '网页读取超时（timeout）';
    case 'network': return '网络连接失败（network）';
    case 'no-readable-text': return '网页没有可读正文（no-readable-text）';
    case 'http-status': return '网页返回异常状态码（http-status）';
    default: return code ?? '没有可读正文';
  }
}

function mergeEvidence(current: readonly Evidence[], added: readonly Evidence[], budget: { count: number; chars: number } = { count: SEARCH_BUDGET.evidenceCount, chars: SEARCH_BUDGET.evidenceChars }): Evidence[] {
  const merged = new Map<string, Evidence>();
  let used = 0;
  for (const item of [...current, ...added]) {
    if (merged.has(item.id) || merged.size >= budget.count) continue;
    const room = budget.chars - used;
    if (room <= 0) break;
    const text = item.text.slice(0, Math.min(SEARCH_BUDGET.excerptChars, room));
    merged.set(item.id, { ...item, text });
    used += text.length;
  }
  return [...merged.values()];
}

export class Assistant {
  private options: AssistantOptions;
  private sessions = new Map<string, Promise<TurnResult>>();
  private senderWindows = new Map<string, number[]>();

  constructor(options: AssistantOptions) {
    this.options = options;
  }

  private clockNow(): number {
    return this.options.now?.() ?? Date.now();
  }

  private allowSender(question: Question, now: number): boolean {
    const limit = this.options.rateLimit;
    if (!limit || !question.senderId) return true;
    if (limit.maxRequests <= 0 || limit.windowMs <= 0) return false;
    const key = `${this.options.selfId}:${question.group}:${question.senderId}`;
    const cutoff = now - limit.windowMs;
    const recent = (this.senderWindows.get(key) ?? []).filter(ts => ts > cutoff);
    if (recent.length >= limit.maxRequests) {
      this.senderWindows.set(key, recent);
      return false;
    }
    recent.push(now);
    this.senderWindows.set(key, recent);
    if (this.senderWindows.size > 1024) {
      const oldest = this.senderWindows.keys().next().value;
      if (oldest !== undefined) this.senderWindows.delete(oldest);
    }
    return true;
  }

  async handle(raw: unknown, signal?: AbortSignal): Promise<TurnResult> {
    if (signal?.aborted) return { kind: 'ignored' };
    const question = parseGroupEvent(raw, this.options.groups, this.options.selfId);
    if (!question) return { kind: 'ignored' };
    const claimedAt = turnContext.getStore()?.body.memoryTime ?? this.clockNow();
    if (!this.allowSender(question, claimedAt)) return { kind: 'ignored' };
    if (!this.options.store.claim(question, claimedAt)) return { kind: 'duplicate' };
    return this.enqueue(question, signal, 'incoming');
  }

  async recover(): Promise<TurnResult[]> {
    const results: TurnResult[] = [];
    for (const question of this.options.store.recover()) {
      if (this.options.groups.has(question.group) && question.key.startsWith(`${this.options.selfId}:`)) results.push(await this.enqueue(question, undefined, 'recovery'));
      else this.options.store.transition(question.key, 'processing', 'failed');
    }
    return results;
  }

  private enqueue(question: Question, signal?: AbortSignal, provenance: 'incoming' | 'recovery' = 'incoming'): Promise<TurnResult> {
    const manager = captureManager();
    let capture: TurnCapture | undefined;
    try { capture = manager?.start(question, this.options.selfId, Boolean(this.options.model.act), Boolean(this.options.supplement), provenance); } catch { console.error('{"type":"trace-capture","status":"start-failed"}'); }
    const key = conversationKey(this.options.selfId, question) ?? question.key;
    const prior = this.sessions.get(key);
    const execute = async () => {
      let result: TurnResult = { kind: 'failed' };
      const queue = capture ? manager?.queue() : undefined;
      try {
        await (prior ? prior.catch(() => undefined) : Promise.resolve());
        queue?.end();
        result = await modelProgressContext.run(progress => { observe({ type: 'model-progress', ...progress }); this.options.store.recordModelProgress(question.key, progress); }, () => modelUsageContext.run(usage => { observe({ type: 'model-usage', ...usage }); this.options.store.recordModelUsage(question.key, usage); }, () => this.process(question, signal)));
        return result;
      }
      finally {
        if (capture && manager) {
          const session = conversationKey(this.options.selfId, question);
          let after;
          try { after = session ? this.options.store.observeConversation(session) : { history: [] }; } catch { capture.incomplete('final-state-unavailable'); }
          const scope = memoryScope(this.options.selfId, question);
          try {
            if (scope) {
              const snapshot = memorySnapshotSchema.safeParse(this.options.store.memory.snapshot(scope));
              if (snapshot.success) capture.body.memoryAfter = snapshot.data;
              else capture.incomplete('final-memory-quota');
            }
          } catch { capture.incomplete('final-memory-unavailable'); }
          try { manager.end(capture, result, this.options.store.state(question.key), after); } catch { console.error('{"type":"trace-capture","status":"finalize-failed"}'); }
        }
      }
    };
    const current = capture && manager ? manager.run(capture, execute) : execute();
    this.sessions.set(key, current);
    void current.finally(() => { if (this.sessions.get(key) === current) this.sessions.delete(key); }).catch(() => undefined);
    return current;
  }

  private async process(question: Question, signal?: AbortSignal): Promise<TurnResult> {
    const { store, supplement, transport } = this.options;
    const model = this.options.model.forTurn?.() ?? this.options.model;
    if (signal?.aborted) { outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'cancel' }); return { kind: 'failed' }; }
    const capture = turnContext.getStore();
    if (capture && model.promptIdentity) capture.body.promptIdentity = model.promptIdentity;
    if (capture && model.publicInfo) capture.body.modelInfo = model.publicInfo;
    const memoryNow = capture?.body.memoryTime ?? this.clockNow();
    if (capture) capture.body.memoryTime = memoryNow;
    const scope = memoryScope(this.options.selfId, question);
    store.memory.prune(memoryNow);
    if (capture && scope) {
      try {
        const snapshot = memorySnapshotSchema.safeParse(store.memory.snapshot(scope));
        if (snapshot.success) capture.body.memoryBefore = snapshot.data;
        else capture.incomplete('initial-memory-quota');
      } catch { capture.incomplete('initial-memory-unavailable'); }
    }
    if (capture) {
      const session = conversationKey(this.options.selfId, question);
      capture.body.conversation = structuredClone(session ? store.readConversation(session, memoryNow) : { history: [] });
    }
    const slashCommand = asSlashCommand(question.text);
    const command = slashCommand ? parseMemoryCommand(slashCommand) : undefined;
    const previousOperation = scope ? store.memory.operation(scope, question.key) : undefined;
    const staleRequest = scope ? store.memory.isStale(scope, question.key) : false;
    let commandHandled = Boolean(previousOperation || command || staleRequest);
    let commandFailed = false;
    let commandText: string | undefined;
    try {
      if (scope && (previousOperation || command)) {
        const result = previousOperation ?? store.memory.execute(scope, question.key, command!, memoryNow);
        commandText = renderMemoryResult(result, store.memory.preferences(scope));
      } else if (staleRequest) commandText = '这条旧请求早于最近一次记忆变更，请重新提问。';
      else if (command) commandText = '缺少提问者身份，不能管理个人记忆。';
    } catch { commandText = '记忆操作失败，请稍后重试。'; commandHandled = true; commandFailed = true; }
    let memoryRevision = scope ? store.memory.revision(scope) : 0;
    const preferences = scope ? store.memory.preferences(scope) : [];
    const sessionKey = conversationKey(this.options.selfId, question);
    const conversation = sessionKey ? store.readConversation(sessionKey, memoryNow) : { history: [] };
    const historyReply = scope && !commandHandled && slashCommand ? routeHistory(slashCommand, conversation.browser, {
      list: options => captureRetrieve({ target: 'history-list', scope, options }, () => store.memory.listHistory(scope, options, memoryNow)),
      read: options => captureRetrieve({ target: 'history-read', scope, options }, () => store.memory.readHistory(scope, options, memoryNow)),
      search: query => captureRetrieve({ target: 'history', scope, query }, () => store.memory.search(scope, query, {}, memoryNow)),
    }, store.memory.historyRevision(scope), question.key, memoryNow) : undefined;
    if (historyReply) { commandHandled = true; commandText = historyReply.text; }
    const helpReply = !commandHandled && slashCommand ? parseHelpCommand(slashCommand) : undefined;
    if (helpReply) { commandHandled = true; commandText = helpReply; }
    const webDirective = !commandHandled && slashCommand ? parseWebDirective(slashCommand) : undefined;
    if (webDirective && !webDirective.question) {
      commandHandled = true;
      commandText = '请在 /不联网 或 /本地 后输入具体问题。';
    }
    const effectiveText = webDirective?.question ? webDirective.question : question.text;
    const publicWebForbidden = this.options.publicWeb === 'forbidden' || webDirective?.publicWeb === 'forbidden' || conversation.pending?.publicWeb === 'forbidden';
    const resolvedConversation = resolveConversation(effectiveText, conversation);
    const { localQuestion, publicOrigin } = resolvedConversation;
    if (!commandHandled && resolvedConversation.overflow) {
      commandHandled = true;
      commandText = '澄清内容已超过短会话容量，请重新完整说明问题和已选条件。';
    }
    const promptTurn = model.promptIdentity && model.act ? new PromptTurn({ format: model.promptIdentity, revision: memoryRevision, key: question.key, question: localQuestion, preferences, conversation }) : undefined;
    let pending: PendingClarification | undefined;
    let pendingCapacityExceeded = false;
    const deadlineSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(this.options.turnTimeoutMs ?? SEARCH_BUDGET.turnMs)]);
    let text = commandText ?? '现有证据不足以支持可靠答案，暂时不知道。';
    let failure: FailureDetail | undefined;
    let failureNotice: string | undefined;
    let semantic = false;
    let recalledAnswer = false;
    let turnTainted = false;
    const carriedPendingTaint = conversation.pending?.taint === 'private';
    let usedEvidenceIds: string[] = [];
    let failureReason: 'model-error' | 'retrieval-error' | 'supplement-error' = 'model-error';
    const classifyFailure = (error: unknown): FailureDetail => {
      if (signal?.aborted) return { kind: 'cancelled', code: 'cancelled' };
      if (deadlineSignal.aborted) return { kind: 'request', code: 'timeout' };
      return error instanceof ModelFailureError ? error.failure : { kind: 'internal', code: 'unexpected' };
    };
    const trace = (stage: TraceEvent['stage'], result: TraceEvent['result'], started: number, evidenceIds: readonly string[] = [], errorCategory?: TraceEvent['errorCategory'], detail?: FailureDetail, sendDiagnostic?: SendDiagnostic, pageFailures?: ReturnType<typeof sanitizePageFailures>) => {
      observe({ type: 'stage', stage, result, durationMs: Math.max(0, Math.min(600000, Math.round(performance.now() - started))), evidenceIds, ...(errorCategory ? { errorCategory } : {}), ...(detail ? { failure: detail } : {}), ...(sendDiagnostic ? { sendDiagnostic } : {}), ...(pageFailures ? { pageFailures } : {}) });
      try { store.recordTrace(question.key, { stage, result, durationMs: performance.now() - started, evidenceIds, ...(errorCategory ? { errorCategory } : {}), ...(detail ? { failure: detail } : {}), ...(sendDiagnostic ? { sendDiagnostic } : {}), ...(pageFailures ? { pageFailures } : {}) }); }
      catch { console.error(JSON.stringify({ type: 'diagnostic-write', status: 'failed' })); }
    };
    const recordFailureNotice = (detail: FailureDetail) => {
      failure = detail;
      if (detail.kind !== 'cancelled') failureNotice = deadlineSignal.aborted ? '本次处理超时，请稍后重试。' : failureReply(detail);
    };
    const recordSuppressedFailure = (error: unknown, message: string, timeoutMessage: string) => {
      const detail = classifyFailure(error);
      if (detail.kind === 'cancelled') failureNotice = undefined;
      else if (detail.kind === 'request' && detail.code === 'timeout') failureNotice = timeoutMessage;
      else failureNotice = message;
    };
    const askModel = async (evidence: readonly Evidence[]) => {
      const started = performance.now();
      trace('model', 'started', started, evidence.map(item => item.id));
      try {
        const answer = await cancellable(() => capturePort('answer', { question: localQuestion, evidence }, () => model.answer(localQuestion, evidence, deadlineSignal)), deadlineSignal);
        const rejected = answer.kind === 'answered' && !hasValidAnswerEvidence(answer.text, answer.evidenceIds, evidence);
        const ids = answer.kind === 'answered' ? answer.evidenceIds.filter(id => evidence.some(item => item.id === id)) : evidence.map(item => item.id);
        trace('model', rejected ? 'rejected' : answer.kind, started, ids, rejected ? 'citation' : undefined);
        return answer;
      } catch (error) {
        const detail = classifyFailure(error);
        const cancelled = detail.kind === 'cancelled' || (detail.kind === 'request' && detail.code === 'timeout');
        const result = detail.kind === 'format' ? 'invalid' : cancelled ? 'cancelled' : 'failed';
        trace('model', result, started, evidence.map(item => item.id), cancelled ? 'cancelled' : 'model', detail);
        recordFailureNotice(detail);
        throw error;
      }
    };
    try {
      if (commandHandled) {
        outcome({ semantic: commandFailed ? 'failed' : 'chat', delivery: 'not-attempted', reason: commandFailed ? 'retrieval-error' : 'complete' });
      } else {
      let started = performance.now();
      let evidence: Evidence[] = [];
      if (this.options.model.act && !model.act) {
        const detail = { kind: 'format' as const, code: 'invalid-action' as const };
        trace('model', 'invalid', started, [], 'model', detail);
        recordFailureNotice(detail);
        throw new ModelFailureError(detail);
      }
      if (!model.act) {
        try { evidence = mergeEvidence([], captureRetrieve({ group: question.group, question: localQuestion, limit: 4 }, () => store.retrieve(question.group, localQuestion, 4))); }
        catch (error) {
          const detail = classifyFailure(error);
          trace('retrieval', detail.kind === 'cancelled' ? 'cancelled' : 'failed', started, [], detail.kind === 'cancelled' ? 'cancelled' : 'retrieval', detail);
          failureReason = 'retrieval-error';
          recordSuppressedFailure(error, '知识库检索失败，请稍后重试。', '知识库检索超时，请稍后重试。');
          throw error;
        }
        trace('retrieval', evidence.length ? 'ok' : 'empty', started, evidence.map(item => item.id));
      }
      let answer = model.act ? { kind: 'need-more' as const } : await askModel(evidence);
      if (model.act) {
        const toolsUsed: string[] = [];
        const localQueries = new Set<string>();
        const publicQueries = new Set<string>();
        const seenPublicCandidates = new Set<string>();
        const historyQueries = new Set<string>();
        let recalled: RecallHit[] = [];
        const addEvidence = (added: readonly Evidence[]) => mergeEvidence(evidence, added, { count: SEARCH_BUDGET.evidenceCount - recalled.length, chars: SEARCH_BUDGET.evidenceChars - recalled.reduce((size, hit) => size + hit.question.length + hit.reply.length, 0) });
        let lastToolResult: 'evidence' | 'empty' | 'denied' | 'failed' | 'budget-exhausted' | undefined;
        let lastActionInvalid = false;
        let publicSearchFailed = false;
        let publicPageIncomplete = false;
        let publicSearchDenied = false;
        let supplementUnavailable = false;
        let consecutivePublicQueryDenials = 0;
        let consecutiveEmptyLocalSearches = 0;
        let historySearchFailed = false;
        const publicFailureNotice = () => {
          const local = toolsUsed.includes('local-search') ? evidence.some(item => item.kind === 'local')
            ? '已检索的本地资料仍不足以确认所问答案。' : '本地检索也未找到相关答案。' : '';
          const publicResult = publicPageIncomplete ? '公开搜索找到了结果，但有原网页未能读取。'
            : evidence.some(item => item.kind === 'web') ? '本次部分公开检索失败，已取得的公开资料仍不足以确认所问答案。'
            : '公开检索服务暂时不可用，未取得可用公开资料。';
          return `${publicResult}${local}现有证据不足以回答，无法确认所问答案。`;
        };
        const toolPolicy: AgentToolPolicy = { publicWeb: publicWebForbidden ? 'forbidden' : 'allowed' };
        let step = 0;
        let finished = false;
        let feedback: AgentFeedback | undefined;
        const semanticRepairs = new Set<AgentFeedback['code']>();
        let bootstrapSteps = 0;
        let urlReadFailure: string | undefined;
        const urlCoverage = new UrlCoverage();
        const urls = requestedUrls(effectiveText);
        const urlReader = this.options.urlReader ?? new UrlReader();
        const urlReads = new Set<string>();
        let urlReadCount = 0;
        const replies = conversationReplies(question.key, conversation);
        const loadedPrivateContext = () => evidence.some(item => item.kind === 'local') || recalled.length > 0;
        const self = model.publicInfo ? { ...model.publicInfo, capabilities: publicCapabilities(Boolean(supplement)) } : undefined;
        let selfInfoFetched = false;
        let sourceListFetched = false;
        const selfInfoQueries = new Set<string>();
        const trustedSelfFacts: string[] = [];
        const groundedReplyUrls = () => new Set<string>([
          ...extractUrls(effectiveText),
          ...evidence.flatMap(item => [...(item.url ? extractUrls(item.url) : []), ...extractUrls(item.text)]),
        ]);
        const hasUnsafeReplySyntax = (value: string, sourceTexts: readonly string[]) => {
          const urlsInValue = extractUrls(value);
          const allowedUrls = urlsInValue.length ? groundedReplyUrls() : undefined;
          return hasPrivateSecret(value)
            || extractUngroundedEmails(value, sourceTexts).length > 0
            || (allowedUrls ? urlsInValue.some(url => !allowedUrls.has(url)) : false);
        };
        const assertCurrent = () => {
          deadlineSignal.throwIfAborted();
          if (scope && (store.memory.revision(scope) !== memoryRevision || store.memory.isStale(scope, question.key))) throw new Error('Memory changed during turn');
        };
        const repair = (code: AgentFeedback['code'], message: string): boolean => {
          if (semanticRepairs.has(code) || semanticRepairs.size >= 2 || step + bootstrapSteps >= SEARCH_BUDGET.steps) return false;
          semanticRepairs.add(code);
          feedback = { code, message };
          return true;
        };
        let toolFailure: { error: unknown } | undefined;
        const askAction = async (): Promise<AgentAction> => {
          step++;
          const modelStarted = performance.now();
          trace('model', 'started', modelStarted, evidence.map(item => item.id));
          let action: AgentAction;
          try {
            const remainingLocalSearches = Math.max(0, SEARCH_BUDGET.localSearches - localQueries.size);
            const remainingHistorySearches = Math.max(0, SEARCH_BUDGET.historySearches - historyQueries.size);
            const maxSteps = Math.max(1, SEARCH_BUDGET.steps - bootstrapSteps);
            const context = { toolPolicy, toolsUsed: [...toolsUsed], maxSteps, remainingLocalSearches, remainingHistorySearches, conversation: structuredClone(conversation), ...(preferences.length ? { preferences: structuredClone(preferences) } : {}), ...(recalled.length ? { recalled: structuredClone(recalled) } : {}), ...(replies.length ? { replies } : {}), ...(feedback ? { feedback } : {}), now: memoryNow, ...(this.options.timeZone ? { timeZone: this.options.timeZone } : {}), ...(lastToolResult ? { lastToolResult } : {}), ...(lastActionInvalid ? { lastActionInvalid: true } : {}) };
            if (scope && (store.memory.revision(scope) !== memoryRevision || store.memory.isStale(scope, question.key))) throw new Error('Memory changed during turn');
            const prompt = promptTurn?.request(evidence, recalled, { ...context, step });
            const modelContext = { ...context, ...(prompt ? { prompt } : {}) };
            const result = await cancellable(() => capturePort('act', { question: localQuestion, evidence, step, context: modelContext }, () => model.act!(localQuestion, evidence.map(item => ({ ...item })), step, structuredClone(modelContext), deadlineSignal)), deadlineSignal);
            if (result.kind === 'invalid') {
              const safe = sanitizeFailure(result.failure);
              action = { kind: 'invalid', ...(safe?.kind === 'format' ? { failure: safe } : {}) };
            } else {
              const parsed = agentActionSchema.safeParse(result);
              action = parsed.success ? parsed.data : { kind: 'invalid', failure: { kind: 'format', code: 'invalid-action' } };
            }
          }
          catch (error) {
            const detail = classifyFailure(error);
            const cancelled = detail.kind === 'cancelled' || (detail.kind === 'request' && detail.code === 'timeout');
            const result = detail.kind === 'format' ? 'invalid' : cancelled ? 'cancelled' : 'failed';
            trace('model', result, modelStarted, evidence.map(item => item.id), cancelled ? 'cancelled' : 'model', detail);
            recordFailureNotice(detail);
            throw error;
          }
          const invalid = action.kind === 'invalid';
          const detail = action.kind === 'invalid' ? action.failure ?? { kind: 'format', code: 'invalid-action' } : undefined;
          trace('model', invalid ? 'invalid' : action.kind === 'search' || action.kind === 'local-search' || action.kind === 'history-search' || action.kind === 'history-read' || action.kind === 'read-url' || action.kind === 'self-info' || action.kind === 'source-list' ? 'need-more' : action.kind === 'chat' || action.kind === 'clarify' || action.kind === 'recalled' || action.kind === 'contextual' || action.kind === 'manage-preference' ? 'answered' : action.kind, modelStarted, action.kind === 'answered' ? action.evidenceIds : evidence.map(item => item.id), invalid ? 'model' : undefined, detail);
          failure = detail;
          if (detail) failureNotice = failureReply(detail);
          return action;
        };
        const executeToolAction = async (action: AgentToolAction, focus?: string): Promise<{ page?: UrlReadEvidence }> => {
          if (action.kind === 'self-info') {
            if (selfInfoQueries.has(action.topic)) {
              lastToolResult = 'denied';
              feedback = { code: 'tool-result', message: '该 self_info 主题已查询，请直接依据已返回数据用 reply_contextual 作答。' };
              return {};
            }
            selfInfoQueries.add(action.topic);
            selfInfoFetched = true;
            if (!toolsUsed.includes('self-info')) toolsUsed.push('self-info');
            lastToolResult = 'evidence';
            const payload = action.topic === 'preferences'
              ? { topic: 'preferences', preferences: preferences.map(item => ({ id: item.id, text: item.text })), summary: renderPreferences(preferences) }
              : action.topic === 'capabilities'
                ? { topic: 'capabilities', publicWebConfigured: Boolean(supplement), publicWebPolicy: toolPolicy.publicWeb, summary: renderCapabilities(Boolean(supplement)) }
                : { topic: 'runtime', configured: Boolean(self), ...(self ? { provider: self.provider, configuredModel: self.configuredModel, summary: renderPublicInfo(self) } : { summary: '当前会话没有可公开的模型配置。' }) };
            const serialized = JSON.stringify(payload);
            trustedSelfFacts.push(serialized);
            feedback = { code: 'tool-result', message: serialized };
            return {};
          }
          if (action.kind === 'source-list') {
            if (sourceListFetched) {
              lastToolResult = 'denied';
              feedback = { code: 'tool-result', message: '当前群资料目录已获取，请直接依据已返回数据用 reply_contextual 作答。' };
              return {};
            }
            const catalog = captureRetrieve({ target: 'source-list', group: question.group }, () => store.sourceCatalog(question.group));
            sourceListFetched = true;
            if (!toolsUsed.includes('source-list')) toolsUsed.push('source-list');
            lastToolResult = catalog.total ? 'evidence' : 'empty';
            const summary = catalog.total ? `当前群可用的知识资料共 ${catalog.total} 项：\n${catalog.titles.map(title => `- ${title}`).join('\n')}${catalog.total > catalog.titles.length ? '\n这里只列出前 20 项。' : ''}` : '当前群还没有导入知识资料。';
            const payload = { status: 'ok', total: catalog.total, titles: catalog.titles, truncated: catalog.total > catalog.titles.length, summary };
            const serialized = JSON.stringify(payload);
            trustedSelfFacts.push(serialized);
            feedback = { code: 'tool-result', message: serialized };
            return {};
          }
          if (action.kind === 'read-url') {
            let url: string;
            try { const parsed = new URL(action.url); parsed.hash = ''; url = parsed.href; }
            catch { lastToolResult = 'denied'; feedback = { code: 'tool-result', message: '网页地址格式无效。' }; return {}; }
            const allowed = urls.includes(url) || evidence.some(item => item.kind === 'web' && item.locator !== SEARCH_EXCERPT_LOCATOR && item.url?.split('#', 1)[0] === url);
            const effectiveFocus = focus ?? action.focus;
            const key = JSON.stringify(effectiveFocus ? [url, action.offset ?? 0, 'focus', effectiveFocus] : [url, action.offset ?? 0]);
            if (urlReadCount >= 4) {
              lastToolResult = 'budget-exhausted'; feedback = { code: 'tool-result', message: '本轮网页读取次数已达上限（4 次），请依据已读取内容作答或澄清。' };
              return {};
            }
            if (toolPolicy.publicWeb === 'forbidden' || !allowed || urlReads.has(key)) {
              lastToolResult = 'denied'; feedback = { code: 'tool-result', message: '网页读取被拒绝：只允许本轮用户给出的链接或本轮已成功读取的公开检索链接，且不得重复同一段。' };
              return {};
            }
            urlReads.add(key);
            urlReadCount++;
            if (!toolsUsed.includes('read-url')) toolsUsed.push('read-url');
            const input = { url, offset: action.offset ?? 0, ...(effectiveFocus ? { focus: effectiveFocus } : {}) };
            const result = await cancellable(() => capturePort('url-read', input, () => urlReader.read(input.url, input.offset, deadlineSignal, effectiveFocus)), deadlineSignal);
            assertCurrent();
            if (effectiveFocus) {
              urlReads.add(JSON.stringify([url, result.kind === 'evidence' ? result.offset : input.offset]));
            }
            lastToolResult = result.kind;
            if (result.kind === 'evidence') {
              evidence = addEvidence([result.evidence]);
              urlCoverage.record(result);
              feedback = { code: 'tool-result', message: JSON.stringify({ status: 'read', requestedUrl: result.requestedUrl, finalUrl: result.finalUrl, offset: result.offset, nextOffset: result.nextOffset, textLength: result.textLength, truncated: result.truncated, partial: urlCoverage.partial(evidence), coverage: urlCoverage.summaryFor(evidence), ...(result.focusMatched !== undefined ? { focusMatched: result.focusMatched } : {}), sections: result.sections?.slice(0, 12) }) };
              return { page: result };
            }
            if (result.code !== 'offset-out-of-range') urlReadFailure = result.code;
            feedback = { code: 'tool-result', message: `网页读取结果：${result.kind}，原因：${result.code}。不能声称已经读到原文。` };
            return {};
          }
          if (action.kind === 'local-search') {
            const query = action.query ?? localQuestion;
            const localKey = query.toLocaleLowerCase().replace(/[\s，。！？；：、,!?]+/gu, ' ').trim();
            if (localQueries.size >= SEARCH_BUDGET.localSearches) { lastToolResult = 'budget-exhausted'; feedback = { code: 'tool-result', message: '本地检索次数已达上限，请依据已有证据回答、澄清或输出 unknown。' }; return {}; }
            if (localQueries.has(localKey)) { lastToolResult = 'denied'; feedback = { code: 'tool-result', message: '该本地查询已执行，不能重复同一查询。请直接依据已有证据回答、换用显著不同的关键词，或在无相关资料时输出 unknown。' }; return {}; }
            localQueries.add(localKey);
            if (!toolsUsed.includes('local-search')) toolsUsed.push('local-search');
            const toolStarted = performance.now();
            trace('retrieval', 'started', toolStarted);
            let localEvidence: Evidence[];
            const beforeIds = new Set(evidence.map(item => item.id));
            try { localEvidence = captureRetrieve({ group: question.group, question: query, limit: 4 }, () => store.retrieve(question.group, query, 4)); evidence = addEvidence(localEvidence); }
            catch (error) {
              const detail = classifyFailure(error);
              trace('retrieval', detail.kind === 'cancelled' ? 'cancelled' : 'failed', toolStarted, [], detail.kind === 'cancelled' ? 'cancelled' : 'retrieval', detail);
              failureReason = 'retrieval-error';
              recordSuppressedFailure(error, '知识库检索失败，请稍后重试。', '知识库检索超时，请稍后重试。');
              throw error;
            }
            const newlyAdded = evidence.filter(item => !beforeIds.has(item.id)).length;
            consecutiveEmptyLocalSearches = localEvidence.length > 0 ? 0 : consecutiveEmptyLocalSearches + 1;
            const remainingLocalSearches = Math.max(0, SEARCH_BUDGET.localSearches - localQueries.size);
            trace('retrieval', localEvidence.length ? 'ok' : 'empty', toolStarted, localEvidence.map(item => item.id));
            lastToolResult = localEvidence.length ? 'evidence' : 'empty';
            feedback = { code: 'tool-result', message: JSON.stringify({ status: localEvidence.length ? 'ok' : 'empty', matched: localEvidence.length, newlyAdded, totalEvidence: evidence.length, remainingLocalSearches, consecutiveEmpty: consecutiveEmptyLocalSearches }) };
            return {};
          }
          if (action.kind === 'history-read') {
            if (!scope || !recalled.some(hit => hit.id === action.id) || historyQueries.size >= SEARCH_BUDGET.historySearches) { lastToolResult = 'denied'; return {}; }
            const queryKey = JSON.stringify(['read', action.id, action.offset ?? 0]);
            if (historyQueries.has(queryKey)) { lastToolResult = 'denied'; return {}; }
            historyQueries.add(queryKey);
            if (!toolsUsed.includes('history-read')) toolsUsed.push('history-read');
            const toolStarted = performance.now();
            trace('retrieval', 'started', toolStarted);
            const detail = captureRetrieve({ target: 'history-read', scope, options: { id: action.id, offset: action.offset ?? 0 } }, () => store.memory.readHistory(scope, { id: action.id, offset: action.offset ?? 0 }, memoryNow));
            if (detail.kind === 'detail' && detail.state === 'confirmed-answer' && detail.replyMessageId && detail.confirmedAt !== undefined) {
              const previous = recalled.find(hit => hit.id === action.id)!;
              recalled = recalled.map(hit => hit.id !== action.id ? hit : { ...previous, question: detail.question.slice(0, 1000), reply: (detail.reply ?? '').slice(0, 2000), questionOffset: detail.questionOffset, replyOffset: detail.replyOffset });
              lastToolResult = 'evidence';
              trace('retrieval', 'ok', toolStarted, [action.id]);
            } else { lastToolResult = 'empty'; trace('retrieval', 'empty', toolStarted); }
            return {};
          }
          if (action.kind === 'history-search') {
            const queryKey = JSON.stringify([action.query, action.after, action.before]);
            if (!scope) { lastToolResult = 'denied'; feedback = { code: 'tool-result', message: '当前会话不支持历史检索。' }; return {}; }
            if (historyQueries.size >= SEARCH_BUDGET.historySearches) { lastToolResult = 'budget-exhausted'; feedback = { code: 'tool-result', message: '历史检索次数已达上限，请依据已有证据或对话记录作答。' }; return {}; }
            if (historyQueries.has(queryKey) || (action.after !== undefined && action.before !== undefined && action.after > action.before)) { lastToolResult = 'denied'; feedback = { code: 'tool-result', message: '该历史查询已执行或时间范围无效，请更换查询条件或依据已有记录作答。' }; return {}; }
            historyQueries.add(queryKey);
            if (!toolsUsed.includes('history-search')) toolsUsed.push('history-search');
            const toolStarted = performance.now();
            trace('retrieval', 'started', toolStarted);
            try {
              const hits = captureRetrieve({ target: 'history', scope, query: action.query, ...(action.after !== undefined ? { after: action.after } : {}), ...(action.before !== undefined ? { before: action.before } : {}) }, () => store.memory.search(scope, action.query, { after: action.after, before: action.before, limit: SEARCH_BUDGET.recalledCount }, memoryNow));
              const beforeIds = new Set(recalled.map(item => item.id));
              const merged = new Map(recalled.map(item => [item.id, item]));
              for (const hit of hits) {
                if (merged.size >= Math.min(SEARCH_BUDGET.recalledCount, SEARCH_BUDGET.evidenceCount - evidence.length)) break;
                merged.set(hit.id, hit);
              }
              let used = 0;
              const room = Math.min(SEARCH_BUDGET.recalledChars, SEARCH_BUDGET.evidenceChars - evidence.reduce((size, item) => size + item.text.length, 0));
              recalled = [...merged.values()].filter(hit => { used += hit.question.length + hit.reply.length; return used <= room; });
              const newlyAdded = recalled.filter(item => !beforeIds.has(item.id)).length;
              const remainingHistorySearches = Math.max(0, SEARCH_BUDGET.historySearches - historyQueries.size);
              lastToolResult = hits.length ? 'evidence' : 'empty';
              feedback = { code: 'tool-result', message: JSON.stringify({ status: hits.length ? 'ok' : 'empty', matched: hits.length, newlyAdded, totalRecalled: recalled.length, remainingHistorySearches }) };
              trace('retrieval', hits.length ? 'ok' : 'empty', toolStarted, hits.map(item => item.id));
            } catch { historySearchFailed = true; lastToolResult = 'failed'; feedback = { code: 'tool-result', message: JSON.stringify({ status: 'failed', next: '历史检索暂时不可用，请依据已有记录作答或说明无法可靠回忆。' }) }; trace('retrieval', 'failed', toolStarted, [], 'retrieval'); }
            return {};
          }
          if (toolPolicy.publicWeb === 'forbidden') {
            lastToolResult = 'denied';
            publicSearchDenied = true;
            if (!repair('tool-result', '用户禁止联网，未执行公开检索。请使用本地资料、说明已有能力或澄清。')) {
              feedback = { code: 'tool-result', message: '用户禁止联网，未执行公开检索。请使用本地资料、说明已有能力或澄清。' };
            }
            return {};
          }
          if (!supplement) {
            supplementUnavailable = true;
            lastToolResult = 'failed';
            feedback = { code: 'tool-result', message: '公开检索尚未配置，请使用本地资料或说明限制。' };
            return {};
          }
          const publicContext = evidence.filter(item => item.kind === 'web').flatMap(item => [item.title, item.text]);
          const taintedHistory = conversation.history.filter(turn => turn.taint === 'private').map(turn => turn.text);
          const privateContext: string[] = [
            ...evidence.filter(item => item.kind !== 'web').flatMap(item => [item.title, item.text]),
            ...recalled.flatMap(item => [item.question, item.reply]),
            ...preferences.flatMap(item => (item.text.match(/[a-z0-9][a-z0-9_-]{2,}/giu) ?? []).filter(token => /_/u.test(token))),
            ...(conversation.pending
              ? conversation.pending.taint === 'private'
                ? [conversation.pending.localTask ?? '', conversation.pending.prompt, ...conversation.pending.options].filter(Boolean)
                : [conversation.pending.localTask ?? '', ...conversation.pending.options].filter(Boolean)
              : []),
            ...taintedHistory,
          ];
          const plannedQuery = SafePublicQuery.planProposal(publicOrigin, action.query, publicContext, privateContext);
          if (!plannedQuery.ok) {
            lastToolResult = 'denied';
            publicSearchDenied = true;
            const exhausted = ++consecutivePublicQueryDenials >= 3;
            feedback = {
              code: 'tool-result',
              message: exhausted
                ? '公开检索查询连续被边界拒绝，不要再搜索。请依据已有证据作答、说明未知或请用户澄清。'
                : describePublicQueryDenial(plannedQuery.reason),
            };
            return {};
          }
          const query = plannedQuery.query.value();
          const queryKey = query.toLocaleLowerCase().replace(/[\s，。！？；：、,!?]+/gu, ' ').trim();
          if (publicQueries.has(queryKey)) { lastToolResult = 'denied'; feedback = { code: 'tool-result', message: '该公开查询已执行，不能重复同一请求。请换合法查询、使用已有资料或说明限制。' }; return {}; }
          publicQueries.add(queryKey);
          const toolStarted = performance.now();
          trace('supplement', 'started', toolStarted);
          let result;
          try { result = await cancellable(() => capturePort('supplement', { question: publicOrigin, proposedQuery: query }, () => supplement.retrieve(publicOrigin, query, deadlineSignal, seenPublicCandidates, publicContext, privateContext)), deadlineSignal); }
          catch (error) {
            const detail = classifyFailure(error);
            trace('supplement', detail.kind === 'cancelled' ? 'cancelled' : 'failed', toolStarted, [], detail.kind === 'cancelled' ? 'cancelled' : 'supplement', detail);
            failureReason = 'supplement-error';
            recordSuppressedFailure(error, '公开检索服务暂时不可用，请稍后重试。', '公开检索超时，请稍后重试。');
            throw error;
          }
          if (!toolsUsed.includes('public-search')) toolsUsed.push('public-search');
          lastToolResult = result.kind;
          const pageFailures = sanitizePageFailures(result.pageFailures);
          const detail = result.kind === 'failed' ? sanitizeFailure(result.failure) : undefined;
          if (pageFailures || (detail?.kind === 'supplement' && detail.phase === 'page')) publicPageIncomplete = true;
          trace('supplement', result.kind === 'evidence' ? 'ok' : result.kind, toolStarted, result.kind === 'evidence' ? result.evidence.map(item => item.id) : [], result.kind === 'failed' ? 'supplement' : undefined, detail, undefined, pageFailures);
          if (result.kind === 'failed') {
            publicSearchFailed = true;
            feedback = { code: 'tool-result', message: JSON.stringify({ status: 'failed', failure: detail, next: '尚未取得可用资料，不得重复相同查询。可换合法查询、使用已有资料或说明限制。' }) };
            return {};
          }
          if (result.kind === 'denied') publicSearchDenied = true;
          if (result.kind === 'denied' || result.kind === 'empty') feedback = { code: 'tool-result', message: result.kind === 'denied' ? '公开检索边界拒绝，未执行查询。请修正、澄清或说明限制。' : '本次未取得可用网页正文，不代表目标网站没有该内容。不要重复相同查询。' };
          if (result.kind !== 'evidence') return {};
          publicSearchDenied = false;
          publicSearchFailed = false;
          if (!pageFailures) publicPageIncomplete = false;
          consecutivePublicQueryDenials = 0;
          const beforeIds = new Set(evidence.map(item => item.id));
          evidence = addEvidence(result.evidence);
          const newlyAdded = evidence.filter(item => !beforeIds.has(item.id)).length;
          const hasReadableWebUrl = result.evidence.some(item => item.url && item.locator !== SEARCH_EXCERPT_LOCATOR);
          feedback = {
            code: 'tool-result',
            message: JSON.stringify({
              status: 'ok',
              matched: result.evidence.length,
              newlyAdded,
              totalEvidence: evidence.length,
              ...(pageFailures ? { pageFailures } : {}),
              ...(hasReadableWebUrl ? { hint: '公开检索已返回网页节选，可能不包含目标页面全部章节。若所需章节、参数或数值未出现在当前节选中，请对该结果中的 url 调用 read-url（可传 focus 关键词或小节标题直达目标段落，或传 offset 分页）读取完整正文后再作答。' } : {}),
            }),
          };
          return {};
        };
        const executeAction = async (input: AgentAction, focus?: string): Promise<{ done: boolean; page?: UrlReadEvidence }> => {
          let action = input;
          try {
            assertCurrent();
            if (action.kind === 'invalid') { lastActionInvalid = true; feedback = { code: 'invalid-action', message: '上一步动作无效。请按工具 schema 修正参数或使用允许的动作，不能把无效动作当成没有资料。' }; text = failureReply(action.failure ?? failure ?? { kind: 'format', code: 'invalid-action' }); return { done: false }; }
            feedback = undefined;
            const recoveredInvalid = lastActionInvalid;
            lastActionInvalid = false;
            if (recoveredInvalid) { text = '现有证据不足以支持可靠答案，暂时不知道。'; failure = undefined; failureNotice = undefined; }
            if (action.kind === 'chat' || action.kind === 'clarify') {
              if (action.kind === 'clarify' && action.task === 'pending' && !conversation.pending) {
                if (repair('invalid-action', '当前没有有效待澄清任务。若要澄清当前用户的新问题，请使用task=current；不能恢复过期或不存在的待澄清任务。')) return { done: false };
                text = '没有可接续的待澄清任务，请重新完整说明问题。';
                outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'budget' });
                finished = true; return { done: true };
              }
              if (action.kind === 'clarify' && action.options.length) {
                const options = [...new Set(action.options.map(option => formatReplyText(option)).filter(Boolean))];
                if (options.length === 1) {
                  if (repair('invalid-action', '去重后仅剩 1 个澄清选项；请提供 2 至 5 个互不相同的选项，或设 options=[] 改为开放追问。')) return { done: false };
                  text = '尚未形成明确的澄清选项，请补充需要查询的对象或条件。';
                  outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'budget' });
                  finished = true; return { done: true };
                }
                action = { ...action, options };
              }
              const replySourceTexts = [effectiveText, ...evidence.map(item => item.text)];
              if (hasUnsafeReplySyntax(action.text, replySourceTexts) || (action.kind === 'clarify' && action.options.some(option => hasUnsafeReplySyntax(option, replySourceTexts)))) {
                if (repair('invalid-citation', '回复不能包含敏感凭据、未核实邮箱或未在上下文中出现的链接，请修正后重试。')) return { done: false };
                text = '回复包含敏感凭据或未核实链接，已阻止发送。';
                outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'citation' });
                finished = true; return { done: true };
              }
              const body = formatModelBody(action.text, action.kind === 'chat' ? action.format : 'plain');
              text = body;
              outcome({ semantic: action.kind, delivery: 'not-attempted', reason: action.kind === 'clarify' && publicSearchFailed ? 'supplement-error' : 'complete' });
              if (action.kind === 'clarify') {
                const keepOffline = this.options.publicWeb === 'forbidden' || webDirective?.publicWeb === 'forbidden' || (action.task === 'pending' && conversation.pending?.publicWeb === 'forbidden');
                const clarifyTainted = publicWebForbidden || ((resolvedConversation.selected || action.task === 'pending') && carriedPendingTaint) || loadedPrivateContext();
                pending = clarificationPending(effectiveText, conversation, resolvedConversation, { ...action, text: body.slice(0, 500), ...(keepOffline ? { publicWeb: 'forbidden' as const } : {}), ...(clarifyTainted ? { taint: 'private' as const } : {}) });
                if (!pending) {
                  pendingCapacityExceeded = true;
                  text = '澄清内容已超过短会话容量，请重新完整说明问题和已选条件。';
                  outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'budget' });
                  finished = true; return { done: true };
                }
                text = renderClarify(body, action.options);
                turnTainted = clarifyTainted;
              } else {
                turnTainted = publicWebForbidden || (resolvedConversation.selected && carriedPendingTaint) || loadedPrivateContext();
              }
              semantic = true;
              finished = true; return { done: true };
            }
            if (action.kind === 'answered') {
              const valid = hasValidAnswerEvidence(action.text, action.evidenceIds, evidence);
              if (!valid && repair('invalid-citation', '答案引用不合法。只通过evidenceIds引用本轮来源，正文不要写未在已引用来源中出现的链接、cite标记或内部handle；讨论先前回复用contextual conversation及当前replyId。外部事实仍须检索。')) return { done: false };
              outcome({ semantic: valid ? 'answered' : 'failed', delivery: 'not-attempted', reason: valid ? 'complete' : 'citation' });
              text = renderAnswer(formatModelBody(action.text, action.format), action.evidenceIds, evidence);
              semantic = valid;
              if (valid) {
                usedEvidenceIds = [...action.evidenceIds];
                turnTainted = publicWebForbidden || (resolvedConversation.selected && carriedPendingTaint) || usedEvidenceIds.some(id => evidence.find(item => item.id === id)?.kind === 'local');
              }
              finished = true; return { done: true };
            }
            if (action.kind === 'recalled') {
              const historyIds = action.historyIds;
              const selected = recalled.filter(item => historyIds.includes(item.id));
              const valid = hasValidReferences(action.text, historyIds, recalled.map(item => item.id), selected.flatMap(item => [item.question, item.reply]));
              if (!valid && repair('invalid-citation', '历史引用无效。只能通过historyIds引用本轮历史，正文不要写cite标记或内部handle。请补查或缩小回答。')) return { done: false };
              text = valid ? renderRecalled(formatModelBody(action.text, action.format), selected) : '无法核实历史记录，暂时不能可靠回忆。';
              semantic = valid;
              recalledAnswer = valid;
              if (valid) turnTainted = true;
              outcome({ semantic: valid ? 'answered' : 'failed', delivery: 'not-attempted', reason: valid ? 'complete' : 'citation' });
              finished = true; return { done: true };
            }
            if (action.kind === 'unknown' || action.kind === 'need-more') {
              if (action.kind === 'need-more' && !toolsUsed.length && !publicSearchDenied && step + bootstrapSteps < SEARCH_BUDGET.steps) {
                if (repair('acquisition-required', '尚未获取信息。知识问题请先使用允许的检索工具；私人历史使用历史工具；自身配置、偏好和用户文本使用对应 contextual 来源。')) return { done: false };
                text = '尚未执行必要的信息获取，暂时无法可靠完成请求。';
                outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'budget' });
                finished = true; return { done: true };
              }
              const unknownText = action.kind === 'unknown' ? action.text?.trim() : undefined;
              const unknownSources = [effectiveText, ...evidence.map(item => item.text)];
              if (unknownText) {
                if (!hasUnsafeReplySyntax(unknownText, unknownSources) && hasSafeContextualText(unknownText, unknownSources.join('\n'))) {
                  text = formatReplyText(unknownText, 'plain');
                } else {
                  if (repair('invalid-citation', 'reply_unknown 说明不能包含敏感凭据、宿主机路径、内部标记或未核实链接，请修正后重试。')) return { done: false };
                  text = unknownNotice(effectiveText, toolsUsed.includes('local-search'));
                }
              } else {
                text = publicSearchFailed || publicPageIncomplete ? publicFailureNotice() : historySearchFailed ? '历史检索暂时不可用，暂时不能可靠回忆。' : publicSearchDenied ? publicDeniedNotice() : unknownNotice(effectiveText, toolsUsed.includes('local-search'));
              }
              semantic = !publicSearchFailed && !historySearchFailed && !publicSearchDenied;
              turnTainted = publicWebForbidden || (resolvedConversation.selected && carriedPendingTaint) || loadedPrivateContext();
              outcome({ semantic: semantic ? 'unknown' : 'failed', delivery: 'not-attempted', reason: publicSearchFailed ? 'supplement-error' : historySearchFailed ? 'retrieval-error' : publicSearchDenied ? 'public-policy' : 'complete' });
              finished = true; return { done: true };
            }
            if (action.kind === 'contextual') {
              const replyId = action.basis === 'conversation' ? action.replyId : undefined;
              const discussedReply = action.basis === 'conversation' ? replies.find(reply => reply.id === replyId) : undefined;
              if (action.basis === 'self' && !selfInfoFetched && !sourceListFetched) {
                if (repair('acquisition-required', '回答自身配置、能力或群资料目录前，请先调用 self_info 或 source_list 获取真实数据，再使用 reply_contextual 作答。')) return { done: false };
                text = '尚未获取自身配置或资料目录，暂时无法确认。';
                outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'budget' });
                finished = true; return { done: true };
              }
              const allowed = action.basis === 'conversation'
                ? canDiscussReply(action.quote, discussedReply, action.text)
                : action.basis === 'self'
                  ? hasSafeContextualText(action.text, [effectiveText, ...trustedSelfFacts].join('\n'))
                  : action.basis === 'preferences'
                    ? hasSafeContextualText(action.text, [effectiveText, ...preferences.map(item => item.text)].join('\n'))
                    : !(action.basis === 'user-text' && urls.length > 0 && evidence.some(item => item.kind === 'web')) && hasSafeContextualText(action.text, effectiveText);
              if (!allowed) {
                if (repair('acquisition-required', action.basis === 'conversation' ? '先前回复引用无效或正文包含禁止语法、未在原回复中出现的链接。需要当前replies中的replyId及原文quote，且不得引用未出现过的链接。' : '上下文回复无效或包含禁止语法、内部句柄或未在用户原文中出现的链接。请移除未核实链接与内部标记，或按当前任务先检索来源作答。')) return { done: false };
                text = '无法确认这次回答的依据，请补充需要处理的文本或问题。';
                outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'citation' });
              } else {
                text = formatReplyText(action.text, action.format);
                semantic = true;
                turnTainted = action.basis === 'preferences'
                  ? true
                  : action.basis === 'self'
                    ? sourceListFetched || publicWebForbidden || (resolvedConversation.selected && carriedPendingTaint) || loadedPrivateContext()
                    : action.basis === 'conversation'
                      ? publicWebForbidden || (resolvedConversation.selected && carriedPendingTaint) || discussedReply?.taint === 'private'
                      : publicWebForbidden || (resolvedConversation.selected && carriedPendingTaint) || loadedPrivateContext();
                outcome({ semantic: 'chat', delivery: 'not-attempted', reason: 'complete' });
              }
              finished = true; return { done: true };
            }
            if (action.kind === 'manage-preference') {
              if (!scope) {
                text = '缺少提问者身份，不能管理个人记忆。';
                semantic = false;
                outcome({ semantic: 'chat', delivery: 'not-attempted', reason: 'complete' });
                finished = true; return { done: true };
              }
              assertCurrent();
              const preferenceCommand: MemoryCommand = action.operation === 'remember'
                ? { kind: 'remember', text: action.text }
                : action.operation === 'update'
                  ? { kind: 'update', id: action.id, text: action.text }
                  : { kind: 'forget', target: action.target };
              const mutationResult = store.memory.execute(scope, question.key, preferenceCommand, memoryNow);
              memoryRevision = store.memory.revision(scope);
              text = renderMemoryResult(mutationResult, store.memory.preferences(scope));
              semantic = false;
              outcome({ semantic: 'chat', delivery: 'not-attempted', reason: 'complete' });
              finished = true; return { done: true };
            }
            const { page } = await executeToolAction(action, focus);
            return { done: false, page };
          } catch (error) {
            toolFailure = { error }; finished = true;
            return { done: true };
          }
        };
        for (const url of urls) {
          if (toolPolicy.publicWeb === 'forbidden') break;
          bootstrapSteps++;
          const { page } = await executeAction({ kind: 'read-url', url });
          if (finished) break;
          if (page) {
            for (const offset of overviewOffsets(page, Math.floor(2 / urls.length))) {
              bootstrapSteps++;
              await executeAction({ kind: 'read-url', url, offset });
              if (finished) break;
            }
          }
          if (finished) break;
        }
        if (urls.length && toolPolicy.publicWeb === 'allowed' && !evidence.length && !toolFailure) {
          text = `未能读取你提供的网页，原因：${describeUrlReadFailure(urlReadFailure)}。未能获取网页原文，当前没有可用依据确认你问的内容，也不会凭空猜测。请检查链接或直接提供正文。`;
          outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'supplement-error' });
          finished = true;
        }
        while (step + bootstrapSteps < SEARCH_BUDGET.steps && !finished) {
          deadlineSignal.throwIfAborted();
          const action = await askAction();
          await executeAction(action);
        }
        if (toolFailure) throw toolFailure.error;
        if (!finished) {
          outcome({
            semantic: 'failed',
            delivery: 'not-attempted',
            reason: !lastActionInvalid && supplementUnavailable
              ? 'missing-service'
              : !lastActionInvalid && publicSearchFailed
                ? 'supplement-error'
                : !lastActionInvalid && publicSearchDenied
                  ? 'public-policy'
                  : 'budget',
          });
          if (!lastActionInvalid) {
            if (supplementUnavailable) text = '公开检索尚未配置，现有证据不足以回答。';
            else if (publicWebForbidden && publicSearchDenied) text = '按照你的要求未联网，现有知识不足以回答。';
            else if (publicSearchFailed || publicPageIncomplete) text = publicFailureNotice();
            else if (historySearchFailed) text = '历史检索暂时不可用，暂时不能可靠回忆。';
            else if (publicSearchDenied) text = publicDeniedNotice();
            else if (lastToolResult === 'empty' && toolsUsed.at(-1) === 'public-search') text = '公开检索未取得可用资料，现有证据不足以回答。';
          }
        }
      } else if (answer.kind !== 'answered') {
        if (publicWebForbidden) {
          outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'public-policy' });
          text = '按照你的要求未联网，现有知识不足以回答。';
          semantic = false;
        } else {
        outcome({ semantic: 'unknown', delivery: 'not-attempted', reason: supplement ? 'complete' : 'missing-service' });
        if (supplement) {
          started = performance.now();
          trace('supplement', 'started', started);
          let result;
          try { result = await cancellable(() => capturePort('supplement', { question: publicOrigin }, () => supplement.retrieve(publicOrigin, undefined, deadlineSignal)), deadlineSignal); }
          catch (error) {
            const detail = classifyFailure(error);
            trace('supplement', detail.kind === 'cancelled' ? 'cancelled' : 'failed', started, [], detail.kind === 'cancelled' ? 'cancelled' : 'supplement', detail);
            failureReason = 'supplement-error';
            recordSuppressedFailure(error, '公开检索服务暂时不可用，请稍后重试。', '公开检索超时，请稍后重试。');
            throw error;
          }
          const pageFailures = sanitizePageFailures(result.pageFailures);
          const detail = result.kind === 'failed' ? sanitizeFailure(result.failure) : undefined;
          trace('supplement', result.kind === 'evidence' ? 'ok' : result.kind, started, result.kind === 'evidence' ? result.evidence.map(item => item.id) : [], result.kind === 'failed' ? 'supplement' : undefined, detail, undefined, pageFailures);
          if (result.kind === 'failed') { failureReason = 'supplement-error'; failureNotice = detail ? failureReply(detail) : '公开检索服务暂时不可用，请稍后重试。'; throw new Error('Web supplement returned a failure'); }
          const insufficientNotice = pageFailures ? '公开搜索找到了结果，但有原网页未能读取。现有证据不足以回答。' : unknownNotice(effectiveText);
          if (result.kind === 'denied') { outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'public-policy' }); text = '现有知识不足，而且无法形成符合数据边界的联网查询。暂时不知道。'; semantic = false; }
          else if (result.kind === 'empty') { text = insufficientNotice; semantic = true; turnTainted = publicWebForbidden || (resolvedConversation.selected && carriedPendingTaint) || evidence.some(item => item.kind === 'local'); }
          else {
            evidence = mergeEvidence(evidence, result.evidence);
            answer = await askModel(evidence);
            text = answer.kind === 'answered' ? renderAnswer(formatModelBody(answer.text, answer.format), answer.evidenceIds, evidence) : insufficientNotice;
            semantic = answer.kind !== 'answered' || hasValidAnswerEvidence(answer.text, answer.evidenceIds, evidence);
            if (answer.kind === 'answered' && semantic) {
              usedEvidenceIds = [...answer.evidenceIds];
              turnTainted = publicWebForbidden || (resolvedConversation.selected && carriedPendingTaint) || usedEvidenceIds.some(id => evidence.find(item => item.id === id)?.kind === 'local');
            } else if (semantic) {
              turnTainted = publicWebForbidden || (resolvedConversation.selected && carriedPendingTaint) || evidence.some(item => item.kind === 'local');
            }
            outcome({ semantic: answer.kind === 'answered' ? semantic ? 'answered' : 'failed' : 'unknown', delivery: 'not-attempted', reason: semantic ? 'complete' : 'citation' });
          }
        } else { text = `${unknownNotice(effectiveText)}联网补充尚未配置。`; semantic = true; turnTainted = publicWebForbidden || (resolvedConversation.selected && carriedPendingTaint) || evidence.some(item => item.kind === 'local'); }
        }
      } else {
        text = renderAnswer(formatModelBody(answer.text, answer.format), answer.evidenceIds, evidence);
        semantic = hasValidAnswerEvidence(answer.text, answer.evidenceIds, evidence);
        if (semantic) {
          usedEvidenceIds = [...answer.evidenceIds];
          turnTainted = publicWebForbidden || (resolvedConversation.selected && carriedPendingTaint) || usedEvidenceIds.some(id => evidence.find(item => item.id === id)?.kind === 'local');
        }
        outcome({ semantic: semantic ? 'answered' : 'failed', delivery: 'not-attempted', reason: semantic ? 'complete' : 'citation' });
      }
      }
    } catch {
      if (signal?.aborted) { outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'cancel' }); return { kind: 'failed' }; }
      semantic = false;
      outcome({ semantic: 'failed', delivery: 'not-attempted', reason: deadlineSignal.aborted ? 'timeout' : failureReason });
      text = failureNotice ?? failureReply(failure ?? { kind: 'internal', code: 'unexpected' });
    }
    if (signal?.aborted) { outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'cancel' }); return { kind: 'failed' }; }
    if (scope && store.memory.revision(scope) !== memoryRevision) {
      outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'cancel' });
      store.transition(question.key, 'processing', 'failed', memoryNow);
      return { kind: 'failed' };
    }
    const sendStarted = performance.now();
    if (!store.transition(question.key, 'processing', 'sending', memoryNow)) return { kind: 'duplicate' };
    trace('send', 'started', sendStarted);
    try {
      if (!capture?.body.outcome) outcome({ semantic: semantic ? 'answered' : 'failed', delivery: 'not-attempted', reason: semantic ? 'complete' : failure ? 'model-error' : 'budget' });
      const result = await capturePort('send', { question, text }, async () => sanitizeSendResultDiagnostic(await transport.send(question, text)));
      if (capture?.body.outcome) capture.body.outcome.delivery = result.kind === 'confirmed' ? 'confirmed' : result.kind === 'unknown' ? 'unknown' : 'failed';
      const commitTime = capture?.body.commitTime ?? this.clockNow();
      if (capture) capture.body.commitTime = commitTime;
      if (result.kind === 'confirmed') {
        trace('send', 'confirmed', sendStarted, [], undefined, undefined, result.diagnostic);

        const nextConversation = historyReply ? boundedConversation({ history: [], ...(historyReply.browser ? { browser: historyReply.browser } : {}) }) : resolvedConversation.overflow || pendingCapacityExceeded ? boundedConversation({ history: conversation.history, ...(conversation.browser ? { browser: conversation.browser } : {}) }) : semantic ? confirmedConversation(conversation, effectiveText, text, pending, turnTainted ? 'private' : undefined) : undefined;
        const epoch = nextConversation && promptTurn?.confirmed(text, nextConversation);
        if (nextConversation && epoch) nextConversation.promptEpoch = epoch;
        if (!store.confirmSent(question, this.options.selfId, nextConversation, commitTime, semantic && !recalledAnswer ? { text, messageId: result.messageId, evidenceIds: usedEvidenceIds, revision: memoryRevision } : undefined, memoryRevision, { text, messageId: result.messageId, semantic: semantic && !recalledAnswer, evidenceIds: usedEvidenceIds })) { store.markUncertain(question, this.options.selfId, capture?.body.commitTime ?? memoryNow); return { kind: 'uncertain' }; }
        return { kind: 'replied', text };
      }
      trace('send', result.kind === 'unknown' ? 'uncertain' : 'failed', sendStarted, [], 'send', undefined, result.diagnostic);
      if (result.kind === 'unknown') store.markUncertain(question, this.options.selfId, capture?.body.commitTime ?? memoryNow);
      else store.transition(question.key, 'sending', 'failed', capture?.body.commitTime ?? memoryNow);
      return { kind: result.kind === 'unknown' ? 'uncertain' : 'failed' };
    } catch {
      if (capture?.body.outcome && capture.body.outcome.delivery !== 'confirmed') capture.body.outcome.delivery = 'unknown';
      trace('send', 'uncertain', sendStarted, [], 'send');
      store.markUncertain(question, this.options.selfId, capture?.body.commitTime ?? memoryNow);
      return { kind: 'uncertain' };
    }
  }
}
