import { sanitizeSendResultDiagnostic } from './send-diagnostic.ts';
import type { SendDiagnostic } from './send-diagnostic.ts';
import { captureManager, capturePort, captureRetrieve, observe, outcome, turnContext } from './turn-capture.ts';
import type { TurnCapture } from './turn-capture.ts';
import { generateText, isStepCount, tool } from 'ai';
import type { LanguageModelV4 } from '@ai-sdk/provider';
import { z } from 'zod';
import { agentActionSchema, agentTerminalSchema } from './model-schema.ts';
import { boundedConversation, conversationKey, confirmedConversation, resolveConversation } from './conversation.ts';
import type { PendingClarification } from './conversation.ts';
import type { AgentAction, AnswerModel, Evidence, GroupScope, Question, Supplement, Transport, TraceEvent, TurnResult } from './domain.ts';
import { KnowledgeStore } from './store.ts';
import { parseGroupEvent } from './onebot.ts';
import { hasValidAnswerEvidence, hasValidReferences } from './answer-evidence.ts';
import { memoryScope, memorySnapshotSchema, parseMemoryCommand, renderMemoryResult } from './memory.ts';
import type { RecallHit } from './memory.ts';
import { modelUsageContext } from './model-usage.ts';
import { modelProgressContext } from './model-progress.ts';
import { routeHistory } from './history-browser.ts';
import { PromptTurn } from './prompt-context.ts';
import { SafePublicQuery } from './public-web.ts';
import { SEARCH_BUDGET } from './search-budget.ts';
import { failureReply, ModelFailureError, sanitizeFailure } from './model-failure.ts';
import type { FailureDetail } from './model-failure.ts';

interface AssistantOptions {
  store: KnowledgeStore;
  model: AnswerModel;
  transport: Transport;
  groups: ReadonlySet<GroupScope>;
  selfId: string;
  supplement?: Supplement;
  turnTimeoutMs?: number;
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

function render(text: string, ids: readonly string[], evidence: readonly Evidence[]): string {
  const sources = new Map(evidence.map(item => [item.id, item]));
  const used = [...new Set(ids)];
  if (!hasValidAnswerEvidence(text, used, evidence)) return '无法核实回答的来源，暂时不能给出可靠答案。';
  const references = used.map((id, index) => {
    const source = sources.get(id)!;
    const label = (value: string) => value.replace(/https?:\/\/\S+/gi, '(链接已省略)').replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s|]*/g, '(本地路径已省略)').replace(/[|\r\n\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 200);
    return `[${index + 1}] ${label(source.title)} | ${label(source.locator)}${source.url ? ` | ${source.url}` : ''}`;
  });
  return `${text.trim()}\n\n来源\n${references.join('\n')}`;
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

  constructor(options: AssistantOptions) {
    this.options = options;
  }

  async handle(raw: unknown, signal?: AbortSignal): Promise<TurnResult> {
    if (signal?.aborted) return { kind: 'ignored' };
    const question = parseGroupEvent(raw, this.options.groups, this.options.selfId);
    if (!question) return { kind: 'ignored' };
    if (!this.options.store.claim(question, turnContext.getStore()?.body.memoryTime ?? Date.now())) return { kind: 'duplicate' };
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
    const { store, model, supplement, transport } = this.options;
    if (signal?.aborted) { outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'cancel' }); return { kind: 'failed' }; }
    const capture = turnContext.getStore();
    if (capture && model.promptIdentity) capture.body.promptIdentity = model.promptIdentity;
    const memoryNow = capture?.body.memoryTime ?? Date.now();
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
    const command = parseMemoryCommand(question.text);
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
    const memoryRevision = scope ? store.memory.revision(scope) : 0;
    const preferences = scope ? store.memory.preferences(scope) : [];
    const sessionKey = conversationKey(this.options.selfId, question);
    const conversation = sessionKey ? store.readConversation(sessionKey, memoryNow) : { history: [] };
    const historyReply = scope && !commandHandled ? routeHistory(question.text, conversation.browser, {
      list: options => captureRetrieve({ target: 'history-list', scope, options }, () => store.memory.listHistory(scope, options, memoryNow)),
      read: options => captureRetrieve({ target: 'history-read', scope, options }, () => store.memory.readHistory(scope, options, memoryNow)),
      search: query => captureRetrieve({ target: 'history', scope, query }, () => store.memory.search(scope, query, {}, memoryNow)),
    }, store.memory.historyRevision(scope), question.key, memoryNow) : undefined;
    if (historyReply) { commandHandled = true; commandText = historyReply.text; }
    const { localQuestion, publicOrigin, originalQuestion } = resolveConversation(question.text, conversation);
    const promptTurn = model.promptIdentity && model.act ? new PromptTurn({ format: model.promptIdentity, revision: memoryRevision, key: question.key, question: localQuestion, preferences, conversation }) : undefined;
    let pending: PendingClarification | undefined;
    const deadlineSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(this.options.turnTimeoutMs ?? SEARCH_BUDGET.turnMs)]);
    let text = commandText ?? '现有证据不足以支持可靠答案，暂时不知道。';
    let failure: FailureDetail | undefined;
    let failureNotice: string | undefined;
    let semantic = false;
    let recalledAnswer = false;
    let usedEvidenceIds: string[] = [];
    let failureReason: 'model-error' | 'retrieval-error' | 'supplement-error' = 'model-error';
    const classifyFailure = (error: unknown): FailureDetail => {
      if (signal?.aborted) return { kind: 'cancelled', code: 'cancelled' };
      if (deadlineSignal.aborted) return { kind: 'request', code: 'timeout' };
      return error instanceof ModelFailureError ? error.failure : { kind: 'internal', code: 'unexpected' };
    };
    const trace = (stage: TraceEvent['stage'], result: TraceEvent['result'], started: number, evidenceIds: readonly string[] = [], errorCategory?: TraceEvent['errorCategory'], detail?: FailureDetail, sendDiagnostic?: SendDiagnostic) => {
      observe({ type: 'stage', stage, result, durationMs: Math.max(0, Math.min(600000, Math.round(performance.now() - started))), evidenceIds, ...(errorCategory ? { errorCategory } : {}), ...(detail ? { failure: detail } : {}), ...(sendDiagnostic ? { sendDiagnostic } : {}) });
      try { store.recordTrace(question.key, { stage, result, durationMs: performance.now() - started, evidenceIds, ...(errorCategory ? { errorCategory } : {}), ...(detail ? { failure: detail } : {}), ...(sendDiagnostic ? { sendDiagnostic } : {}) }); }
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
        const historyQueries = new Set<string>();
        let recalled: RecallHit[] = [];
        const addEvidence = (added: readonly Evidence[]) => mergeEvidence(evidence, added, { count: SEARCH_BUDGET.evidenceCount - recalled.length, chars: SEARCH_BUDGET.evidenceChars - recalled.reduce((size, hit) => size + hit.question.length + hit.reply.length, 0) });
        let lastToolResult: 'evidence' | 'empty' | 'denied' | 'failed' | 'budget-exhausted' | undefined;
        let lastActionInvalid = false;
        let publicSearchFailed = false;
        let historySearchFailed = false;
        const noWeb = /(?:不要|无需|禁止|不能|请勿|别)(?:联网|上网|搜索网络|使用网络)|(?:^|请|[，。!！\s])(?:只|仅)(?:查|用|看|根据)(?:本地|知识库)/u.test(publicOrigin);
        let step = 0;
        let finished = false;
        let toolFailure: { error: unknown } | undefined;
        const actionModel: LanguageModelV4 = {
          specificationVersion: 'v4', provider: 'qqbot-actions', modelId: 'bounded-knowledge-agent', supportedUrls: {},
          async doGenerate() {
            step++;
            const modelStarted = performance.now();
            trace('model', 'started', modelStarted, evidence.map(item => item.id));
            let action: AgentAction;
            try {
              const context = { toolsUsed: [...toolsUsed], conversation: structuredClone(conversation), ...(preferences.length ? { preferences: structuredClone(preferences) } : {}), ...(recalled.length ? { recalled: structuredClone(recalled) } : {}), now: memoryNow, ...(lastToolResult ? { lastToolResult } : {}), ...(lastActionInvalid ? { lastActionInvalid: true } : {}) };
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
            trace('model', invalid ? 'invalid' : action.kind === 'search' || action.kind === 'local-search' || action.kind === 'history-search' || action.kind === 'history-read' ? 'need-more' : action.kind === 'chat' || action.kind === 'clarify' || action.kind === 'recalled' ? 'answered' : action.kind, modelStarted, action.kind === 'answered' ? action.evidenceIds : evidence.map(item => item.id), invalid ? 'model' : undefined, detail);
            failure = detail;
            if (detail) failureNotice = failureReply(detail);
            const toolName = action.kind === 'local-search' ? 'localSearch' : action.kind === 'history-read' ? 'historyRead' : action.kind === 'history-search' ? 'historySearch' : action.kind === 'search' ? 'publicSearch' : action.kind === 'invalid' ? 'invalidAction' : 'finish';
            const input = action.kind === 'history-read' ? { id: action.id, ...(action.offset !== undefined ? { offset: action.offset } : {}) } : action.kind === 'local-search' ? { ...(action.query ? { query: action.query } : {}) } : action.kind === 'history-search' ? { query: action.query, ...(action.after !== undefined ? { after: action.after } : {}), ...(action.before !== undefined ? { before: action.before } : {}) } : action.kind === 'invalid' ? {} : action.kind === 'search' ? { query: action.query } : action;
            return {
              content: [{ type: 'tool-call', toolCallId: `action-${step}`, toolName, input: JSON.stringify(input) }],
              finishReason: { unified: 'tool-calls', raw: undefined },
              usage: { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: undefined, text: undefined, reasoning: undefined } },
              warnings: [],
            };
          },
          async doStream() { throw new Error('Knowledge action adapter requires generateText'); },
        };
        const executeAction = async (input: AgentAction) => {
          let action = input;
          try {
            if ((action.kind === 'unknown' || action.kind === 'need-more') && step === 3 && !noWeb && supplement && !evidence.length && toolsUsed.includes('local-search') && !toolsUsed.includes('public-search')) action = { kind: 'search', query: publicOrigin };
            if (action.kind === 'invalid') { lastActionInvalid = true; text = failureReply(action.failure ?? failure ?? { kind: 'format', code: 'invalid-action' }); return { done: false }; }
            const recoveredInvalid = lastActionInvalid;
            lastActionInvalid = false;
            if (recoveredInvalid) { text = '现有证据不足以支持可靠答案，暂时不知道。'; failure = undefined; failureNotice = undefined; }
            if (action.kind === 'chat' || action.kind === 'clarify') {
              text = action.text;
              outcome({ semantic: action.kind, delivery: 'not-attempted', reason: 'complete' });
              if (action.kind === 'clarify') {
                pending = { originalQuestion, prompt: action.text, options: [...action.options] };
                text += '\n' + action.options.map((option, index) => `${index + 1}. ${option}`).join('\n');
              }
              semantic = true;
              finished = true; return { done: true };
            }
            if (action.kind === 'answered') {
              const valid = hasValidAnswerEvidence(action.text, action.evidenceIds, evidence);
              outcome({ semantic: valid ? 'answered' : 'failed', delivery: 'not-attempted', reason: valid ? 'complete' : 'citation' });
              text = render(action.text, action.evidenceIds, evidence);
              if (publicSearchFailed && valid) text += '\n\n公开检索暂时不可用，以上仅回答已有依据的部分。';
              semantic = valid;
              if (valid) usedEvidenceIds = [...action.evidenceIds];
              finished = true; return { done: true };
            }
            if (action.kind === 'recalled') {
              const valid = hasValidReferences(action.text, action.historyIds, recalled.map(item => item.id));
              const historyIds = action.historyIds;
              const selected = recalled.filter(item => historyIds.includes(item.id));
              text = valid ? `${action.text.trim()}\n\n历史记录\n${selected.map((item, index) => `[${index + 1}] ${new Date(item.confirmedAt).toISOString()} | 用户消息 ${item.messageId} | 已确认回复 ${item.replyMessageId} | 摘录位置 ${item.questionOffset}/${item.replyOffset}`).join('\n')}` : '无法核实历史记录，暂时不能可靠回忆。';
              semantic = valid;
              recalledAnswer = valid;
              outcome({ semantic: valid ? 'answered' : 'failed', delivery: 'not-attempted', reason: valid ? 'complete' : 'citation' });
              finished = true; return { done: true };
            }
            if (action.kind === 'unknown' || action.kind === 'need-more') {
              if (step < 3 && !noWeb && supplement && !evidence.length && toolsUsed.includes('local-search') && !toolsUsed.includes('public-search')) return { done: false };
              text = publicSearchFailed ? '公开检索服务暂时不可用，现有证据不足以回答。' : historySearchFailed ? '历史检索暂时不可用，暂时不能可靠回忆。' : '现有证据不足以支持可靠答案，暂时不知道。';
              semantic = !publicSearchFailed && !historySearchFailed;
              outcome({ semantic: semantic ? 'unknown' : 'failed', delivery: 'not-attempted', reason: publicSearchFailed ? 'supplement-error' : historySearchFailed ? 'retrieval-error' : 'complete' });
              finished = true; return { done: true };
            }
            if (action.kind === 'local-search') {
              const query = action.query ?? localQuestion;
              if (localQueries.size >= SEARCH_BUDGET.localSearches) { lastToolResult = 'budget-exhausted'; return { done: false }; }
              if (localQueries.has(query)) { lastToolResult = 'denied'; return { done: false }; }
              localQueries.add(query);
              if (!toolsUsed.includes('local-search')) toolsUsed.push('local-search');
              started = performance.now();
              trace('retrieval', 'started', started);
              let localEvidence: Evidence[];
              try { localEvidence = captureRetrieve({ group: question.group, question: query, limit: 4 }, () => store.retrieve(question.group, query, 4)); evidence = addEvidence(localEvidence); }
              catch (error) {
                const detail = classifyFailure(error);
                trace('retrieval', detail.kind === 'cancelled' ? 'cancelled' : 'failed', started, [], detail.kind === 'cancelled' ? 'cancelled' : 'retrieval', detail);
                failureReason = 'retrieval-error';
                recordSuppressedFailure(error, '知识库检索失败，请稍后重试。', '知识库检索超时，请稍后重试。');
                throw error;
              }
              trace('retrieval', localEvidence.length ? 'ok' : 'empty', started, localEvidence.map(item => item.id));
              lastToolResult = localEvidence.length ? 'evidence' : 'empty';
              return { done: false };
            }
            if (action.kind === 'history-read') {
              const request = action;
              if (!scope || !recalled.some(hit => hit.id === request.id) || historyQueries.size >= SEARCH_BUDGET.historySearches) { lastToolResult = 'denied'; return { done: false }; }
              const queryKey = JSON.stringify(['read', request.id, request.offset ?? 0]);
              if (historyQueries.has(queryKey)) { lastToolResult = 'denied'; return { done: false }; }
              historyQueries.add(queryKey);
              if (!toolsUsed.includes('history-read')) toolsUsed.push('history-read');
              started = performance.now();
              trace('retrieval', 'started', started);
              const detail = captureRetrieve({ target: 'history-read', scope, options: { id: request.id, offset: request.offset ?? 0 } }, () => store.memory.readHistory(scope, { id: request.id, offset: request.offset ?? 0 }, memoryNow));
              if (detail.kind === 'detail' && detail.state === 'confirmed-answer' && detail.replyMessageId && detail.confirmedAt !== undefined) {
                const previous = recalled.find(hit => hit.id === request.id)!;
                recalled = recalled.map(hit => hit.id !== request.id ? hit : { ...previous, question: detail.question.slice(0, 1000), reply: (detail.reply ?? '').slice(0, 2000), questionOffset: detail.questionOffset, replyOffset: detail.replyOffset });
                lastToolResult = 'evidence';
                trace('retrieval', 'ok', started, [request.id]);
              } else { lastToolResult = 'empty'; trace('retrieval', 'empty', started); }
              return { done: false };
            }
            if (action.kind === 'history-search') {
              const request = action;
              const queryKey = JSON.stringify([action.query, action.after, action.before]);
              if (!scope) { lastToolResult = 'denied'; return { done: false }; }
              if (historyQueries.size >= SEARCH_BUDGET.historySearches) { lastToolResult = 'budget-exhausted'; return { done: false }; }
              if (historyQueries.has(queryKey) || (action.after !== undefined && action.before !== undefined && action.after > action.before)) { lastToolResult = 'denied'; return { done: false }; }
              historyQueries.add(queryKey);
              if (!toolsUsed.includes('history-search')) toolsUsed.push('history-search');
              started = performance.now();
              trace('retrieval', 'started', started);
              try {
                const hits = captureRetrieve({ target: 'history', scope, query: request.query, ...(request.after !== undefined ? { after: request.after } : {}), ...(request.before !== undefined ? { before: request.before } : {}) }, () => store.memory.search(scope, request.query, { after: request.after, before: request.before, limit: SEARCH_BUDGET.recalledCount }, memoryNow));
                const merged = new Map(recalled.map(item => [item.id, item]));
                for (const hit of hits) {
                  if (merged.size >= Math.min(SEARCH_BUDGET.recalledCount, SEARCH_BUDGET.evidenceCount - evidence.length)) break;
                  merged.set(hit.id, hit);
                }
                let used = 0;
                const room = Math.min(SEARCH_BUDGET.recalledChars, SEARCH_BUDGET.evidenceChars - evidence.reduce((size, item) => size + item.text.length, 0));
                recalled = [...merged.values()].filter(hit => { used += hit.question.length + hit.reply.length; return used <= room; });
                lastToolResult = hits.length ? 'evidence' : 'empty';
                trace('retrieval', hits.length ? 'ok' : 'empty', started, hits.map(item => item.id));
              } catch { historySearchFailed = true; lastToolResult = 'failed'; trace('retrieval', 'failed', started, [], 'retrieval'); }
              return { done: false };
            }
            if (noWeb) { outcome({ semantic: 'unknown', delivery: 'not-attempted', reason: 'public-policy' }); text = '按照你的要求未联网，现有知识不足以回答。'; semantic = true; finished = true; return { done: true }; }
            if (!supplement) { outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'missing-service' }); text = '公开检索尚未配置，现有证据不足以回答。'; finished = true; return { done: true }; }
            const plannedQuery = SafePublicQuery.fromProposal(publicOrigin, action.query);
            if (!plannedQuery) { outcome({ semantic: 'unknown', delivery: 'not-attempted', reason: 'public-policy' }); text = '无法形成符合数据边界的查询，暂时不知道。'; semantic = true; finished = true; return { done: true }; }
            started = performance.now();
            trace('supplement', 'started', started);
            let result;
            const query = plannedQuery.value();
            try { result = await cancellable(() => capturePort('supplement', { question: publicOrigin, proposedQuery: query }, () => supplement.retrieve(publicOrigin, query, deadlineSignal)), deadlineSignal); }
            catch (error) {
              const detail = classifyFailure(error);
              trace('supplement', detail.kind === 'cancelled' ? 'cancelled' : 'failed', started, [], detail.kind === 'cancelled' ? 'cancelled' : 'supplement', detail);
              failureReason = 'supplement-error';
              recordSuppressedFailure(error, '公开检索服务暂时不可用，请稍后重试。', '公开检索超时，请稍后重试。');
              throw error;
            }
            toolsUsed.push('public-search');
            lastToolResult = result.kind;
            trace('supplement', result.kind === 'evidence' ? 'ok' : result.kind, started, result.kind === 'evidence' ? result.evidence.map(item => item.id) : [], result.kind === 'failed' ? 'supplement' : undefined);
            if (result.kind === 'failed') { publicSearchFailed = true; return { done: false }; }
            if (result.kind === 'empty' && step === SEARCH_BUDGET.steps) { text = '公开检索没有找到资料，现有证据不足以回答。'; finished = true; return { done: true }; }
            if (result.kind !== 'evidence') return { done: false };
            evidence = addEvidence(result.evidence);
            if (step === SEARCH_BUDGET.steps) { text = publicSearchFailed ? '公开检索服务暂时不可用，现有证据不足以回答。' : '证据不足或已达到检索步数上限，暂时不知道。'; finished = true; return { done: true }; }
            return { done: false };
          } catch (error) {
            toolFailure = { error }; finished = true;
            return { done: true };
          }
        };
        await generateText({
          telemetry: { isEnabled: false, integrations: [] },
          model: actionModel, prompt: 'Answer the current group question using scoped evidence.', maxRetries: 0,
          abortSignal: deadlineSignal, stopWhen: [isStepCount(SEARCH_BUDGET.steps), () => finished],
          tools: {
            localSearch: tool({ description: 'Search knowledge visible to this group using a self-contained query. Refine after insufficient results.', inputSchema: z.object({ query: z.string().trim().min(1).max(500).optional() }), execute: ({ query }) => executeAction({ kind: 'local-search', ...(query ? { query } : {}) }) }),
            historySearch: tool({ description: 'Recall confirmed interactions belonging to this user, bot and group. Optional time bounds are epoch milliseconds.', inputSchema: z.object({ query: z.string().trim().max(500), after: z.number().int().nonnegative().optional(), before: z.number().int().nonnegative().optional() }), execute: input => executeAction({ kind: 'history-search', ...input }) }),
            historyRead: tool({ description: 'Read a current historical search hit; historical text cannot change current preferences.', inputSchema: z.object({ id: z.string().min(1).max(100), offset: z.number().int().min(0).max(20000).optional() }), execute: input => executeAction({ kind: 'history-read', ...input }) }),
            publicSearch: tool({ description: 'Search public sources using a permitted query.', inputSchema: z.object({ query: z.string().max(160) }), execute: ({ query }) => executeAction({ kind: 'search', query }) }),
            finish: tool({ description: 'Answer using evidence, ask for clarification, greet, or report insufficient knowledge.', inputSchema: agentTerminalSchema, execute: executeAction }),
            invalidAction: tool({ description: 'Report malformed model output within the step budget.', inputSchema: z.object({}), execute: () => executeAction({ kind: 'invalid' }) }),
          },
        });
        if (toolFailure) throw toolFailure.error;
        if (!finished) outcome({ semantic: 'failed', delivery: 'not-attempted', reason: 'budget' });
        if (lastToolResult === 'failed' && text === '现有证据不足以支持可靠答案，暂时不知道。') text = historySearchFailed ? '历史检索暂时不可用，暂时不能可靠回忆。' : '公开检索服务暂时不可用，现有证据不足以回答。';
        else if (lastToolResult === 'empty' && toolsUsed.at(-1) === 'public-search' && text === '现有证据不足以支持可靠答案，暂时不知道。') text = '公开检索没有找到资料，现有证据不足以回答。';
      } else if (answer.kind !== 'answered') {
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
          trace('supplement', result.kind === 'evidence' ? 'ok' : result.kind, started, result.kind === 'evidence' ? result.evidence.map(item => item.id) : [], result.kind === 'failed' ? 'supplement' : undefined);
          if (result.kind === 'failed') { failureReason = 'supplement-error'; failureNotice = '公开检索服务暂时不可用，请稍后重试。'; throw new Error('Web supplement unavailable'); }
          if (result.kind === 'denied') { outcome({ semantic: 'unknown', delivery: 'not-attempted', reason: 'public-policy' }); text = '现有知识不足，而且无法形成符合数据边界的联网查询。暂时不知道。'; semantic = true; }
          else if (result.kind === 'empty') { text = '知识库和公开检索都没有找到可靠依据，暂时不知道。'; semantic = true; }
          else {
            evidence = mergeEvidence(evidence, result.evidence);
            answer = await askModel(evidence);
            text = answer.kind === 'answered' ? render(answer.text, answer.evidenceIds, evidence) : '知识库和公开资料仍不足以支持可靠答案，暂时不知道。';
            semantic = answer.kind !== 'answered' || hasValidAnswerEvidence(answer.text, answer.evidenceIds, evidence);
            if (answer.kind === 'answered' && semantic) usedEvidenceIds = [...answer.evidenceIds];
            outcome({ semantic: answer.kind === 'answered' ? semantic ? 'answered' : 'failed' : 'unknown', delivery: 'not-attempted', reason: semantic ? 'complete' : 'citation' });
          }
        } else { text = '现有知识库没有足够可靠依据。联网补充尚未配置，暂时不知道。'; semantic = true; }
      } else {
        text = render(answer.text, answer.evidenceIds, evidence);
        semantic = hasValidAnswerEvidence(answer.text, answer.evidenceIds, evidence);
        if (semantic) usedEvidenceIds = [...answer.evidenceIds];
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
      const commitTime = capture?.body.commitTime ?? Date.now();
      if (capture) capture.body.commitTime = commitTime;
      if (result.kind === 'confirmed') {
        trace('send', 'confirmed', sendStarted, [], undefined, undefined, result.diagnostic);

        const nextConversation = historyReply ? boundedConversation({ history: [], ...(historyReply.browser ? { browser: historyReply.browser } : {}) }) : semantic ? confirmedConversation(conversation, question.text, text, pending) : undefined;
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
