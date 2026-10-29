import type { AgentAction, AnswerModel, Evidence, GroupScope, Question, Supplement, Transport, TraceEvent, TurnResult } from './domain.ts';
import { KnowledgeStore } from './store.ts';
import { parseGroupEvent } from './onebot.ts';
import { hasValidAnswerEvidence } from './answer-evidence.ts';
import { SafePublicQuery } from './public-web.ts';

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

function mergeEvidence(current: readonly Evidence[], added: readonly Evidence[]): Evidence[] {
  const merged = new Map(current.map(item => [item.id, item]));
  for (const item of added) if (!merged.has(item.id)) merged.set(item.id, item);
  return [...merged.values()].slice(0, 7);
}

export class Assistant {
  private options: AssistantOptions;

  constructor(options: AssistantOptions) {
    this.options = options;
  }

  async handle(raw: unknown, signal?: AbortSignal): Promise<TurnResult> {
    if (signal?.aborted) return { kind: 'ignored' };
    const question = parseGroupEvent(raw, this.options.groups, this.options.selfId);
    if (!question) return { kind: 'ignored' };
    if (!this.options.store.claim(question)) return { kind: 'duplicate' };
    return this.process(question, signal);
  }

  async recover(): Promise<TurnResult[]> {
    const results: TurnResult[] = [];
    for (const question of this.options.store.recover()) {
      if (this.options.groups.has(question.group) && question.key.startsWith(`${this.options.selfId}:`)) results.push(await this.process(question));
      else this.options.store.transition(question.key, 'processing', 'failed');
    }
    return results;
  }

  private async process(question: Question, signal?: AbortSignal): Promise<TurnResult> {
    const { store, model, supplement, transport } = this.options;
    const deadlineSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(this.options.turnTimeoutMs ?? 45_000)]);
    let text = '现有证据不足以支持可靠答案，暂时不知道。';
    const trace = (stage: TraceEvent['stage'], result: TraceEvent['result'], started: number, evidenceIds: readonly string[] = [], errorCategory?: TraceEvent['errorCategory']) => {
      try { store.recordTrace(question.key, { stage, result, durationMs: performance.now() - started, evidenceIds, ...(errorCategory ? { errorCategory } : {}) }); }
      catch { console.error(JSON.stringify({ type: 'diagnostic-write', status: 'failed' })); }
    };
    const askModel = async (evidence: readonly Evidence[]) => {
      const started = performance.now();
      trace('model', 'started', started, evidence.map(item => item.id));
      try {
        const answer = await cancellable(() => model.answer(question.text, evidence, deadlineSignal), deadlineSignal);
        const rejected = answer.kind === 'answered' && !hasValidAnswerEvidence(answer.text, answer.evidenceIds, evidence);
        const ids = answer.kind === 'answered' ? answer.evidenceIds.filter(id => evidence.some(item => item.id === id)) : evidence.map(item => item.id);
        trace('model', rejected ? 'rejected' : answer.kind, started, ids, rejected ? 'citation' : undefined);
        return answer;
      } catch (error) { trace('model', deadlineSignal.aborted ? 'cancelled' : 'failed', started, evidence.map(item => item.id), deadlineSignal.aborted ? 'cancelled' : 'model'); throw error; }
    };
    try {
      let started = performance.now();
      let evidence: Evidence[] = [];
      if (!model.act) {
        try { evidence = store.retrieve(question.group, question.text, 4); }
        catch (error) { trace('retrieval', signal?.aborted ? 'cancelled' : 'failed', started, [], signal?.aborted ? 'cancelled' : 'retrieval'); throw error; }
        trace('retrieval', evidence.length ? 'ok' : 'empty', started, evidence.map(item => item.id));
      }
      let answer = model.act ? { kind: 'need-more' as const } : await askModel(evidence);
      if (model.act) {
        const toolsUsed: string[] = [];
        let lastToolResult: 'evidence' | 'empty' | 'denied' | 'failed' | undefined;
        let lastActionInvalid = false;
        let publicSearchFailed = false;
        const noWeb = /(?:不要|无需|禁止|不能|请勿|别)(?:联网|上网|搜索网络|使用网络)|(?:^|请|[，。!！\s])(?:只|仅)(?:查|用|看|根据)(?:本地|知识库)/u.test(question.text);
        for (let step = 1; step <= 4; step++) {
          const modelStarted = performance.now();
          trace('model', 'started', modelStarted, evidence.map(item => item.id));
          let action: AgentAction;
          try { action = await cancellable(() => model.act!(question.text, evidence, step, { toolsUsed, ...(lastToolResult ? { lastToolResult } : {}), ...(lastActionInvalid ? { lastActionInvalid: true } : {}) }, deadlineSignal), deadlineSignal); }
          catch (error) { trace('model', deadlineSignal.aborted ? 'cancelled' : 'failed', modelStarted, evidence.map(item => item.id), deadlineSignal.aborted ? 'cancelled' : 'model'); throw error; }
          trace('model', action.kind === 'invalid' ? 'failed' : action.kind === 'search' || action.kind === 'local-search' ? 'need-more' : action.kind, modelStarted, action.kind === 'answered' ? action.evidenceIds : evidence.map(item => item.id), action.kind === 'invalid' ? 'model' : undefined);
          if ((action.kind === 'unknown' || action.kind === 'need-more') && step === 3 && !noWeb && supplement && !evidence.length && toolsUsed.includes('local-search') && !toolsUsed.includes('public-search')) action = { kind: 'search', query: question.text };
          if (action.kind === 'invalid') { lastActionInvalid = true; text = '模型或检索服务暂时不可用，请稍后重试。这不是知识库没有答案。'; continue; }
          lastActionInvalid = false;
          if (action.kind === 'answered') {
            text = render(action.text, action.evidenceIds, evidence);
            if (publicSearchFailed && hasValidAnswerEvidence(action.text, action.evidenceIds, evidence)) text += '\n\n公开检索暂时不可用，以上仅回答已有依据的部分。';
            break;
          }
          if (action.kind === 'unknown' || action.kind === 'need-more') {
            if (step < 3 && !noWeb && supplement && !evidence.length && toolsUsed.includes('local-search') && !toolsUsed.includes('public-search')) continue;
            text = publicSearchFailed ? '公开检索服务暂时不可用，现有证据不足以回答。' : '现有证据不足以支持可靠答案，暂时不知道。'; break;
          }
          if (action.kind === 'local-search') {
            if (toolsUsed.includes('local-search')) { lastToolResult = 'empty'; continue; }
            toolsUsed.push('local-search');
            started = performance.now();
            trace('retrieval', 'started', started);
            let localEvidence: Evidence[];
            try { localEvidence = store.retrieve(question.group, question.text, 4); evidence = mergeEvidence(evidence, localEvidence); }
            catch (error) { trace('retrieval', signal?.aborted ? 'cancelled' : 'failed', started, [], signal?.aborted ? 'cancelled' : 'retrieval'); throw error; }
            trace('retrieval', localEvidence.length ? 'ok' : 'empty', started, localEvidence.map(item => item.id));
            lastToolResult = localEvidence.length ? 'evidence' : 'empty';
            continue;
          }
          if (noWeb) { text = '按照你的要求未联网，现有知识不足以回答。'; break; }
          if (!supplement) { text = '公开检索尚未配置，现有证据不足以回答。'; break; }
          if (!SafePublicQuery.fromProposal(question.text, action.query)) { text = '无法形成符合数据边界的查询，暂时不知道。'; break; }
          started = performance.now();
          trace('supplement', 'started', started);
          let result;
          try { result = await cancellable(() => supplement.retrieve(question.text, action.query, deadlineSignal), deadlineSignal); }
          catch (error) { trace('supplement', deadlineSignal.aborted ? 'cancelled' : 'failed', started, [], deadlineSignal.aborted ? 'cancelled' : 'supplement'); throw error; }
          toolsUsed.push('public-search');
          lastToolResult = result.kind;
          trace('supplement', result.kind === 'evidence' ? 'ok' : result.kind, started, result.kind === 'evidence' ? result.evidence.map(item => item.id) : [], result.kind === 'failed' ? 'supplement' : undefined);
          if (result.kind === 'failed') { publicSearchFailed = true; continue; }
          if (result.kind === 'empty' && step === 4) { text = '公开检索没有找到资料，现有证据不足以回答。'; break; }
          if (result.kind !== 'evidence') continue;
          evidence = mergeEvidence(evidence, result.evidence);
          if (step === 4) { text = publicSearchFailed ? '公开检索服务暂时不可用，现有证据不足以回答。' : '证据不足或已达到检索步数上限，暂时不知道。'; break; }
        }
        if (lastToolResult === 'failed' && text === '现有证据不足以支持可靠答案，暂时不知道。') text = '公开检索服务暂时不可用，现有证据不足以回答。';
        else if (lastToolResult === 'empty' && toolsUsed.at(-1) === 'public-search' && text === '现有证据不足以支持可靠答案，暂时不知道。') text = '公开检索没有找到资料，现有证据不足以回答。';
      } else if (answer.kind !== 'answered') {
        if (supplement) {
          started = performance.now();
          trace('supplement', 'started', started);
          let result;
          try { result = await cancellable(() => supplement.retrieve(question.text, undefined, deadlineSignal), deadlineSignal); }
          catch (error) { trace('supplement', deadlineSignal.aborted ? 'cancelled' : 'failed', started, [], deadlineSignal.aborted ? 'cancelled' : 'supplement'); throw error; }
          trace('supplement', result.kind === 'evidence' ? 'ok' : result.kind, started, result.kind === 'evidence' ? result.evidence.map(item => item.id) : [], result.kind === 'failed' ? 'supplement' : undefined);
          if (result.kind === 'failed') throw new Error('Web supplement unavailable');
          if (result.kind === 'denied') text = '现有知识不足，而且无法形成符合数据边界的联网查询。暂时不知道。';
          else if (result.kind === 'empty') text = '知识库和公开检索都没有找到可靠依据，暂时不知道。';
          else {
            evidence = [...evidence, ...result.evidence].slice(0, 7);
            answer = await askModel(evidence);
            text = answer.kind === 'answered' ? render(answer.text, answer.evidenceIds, evidence) : '知识库和公开资料仍不足以支持可靠答案，暂时不知道。';
          }
        } else text = '现有知识库没有足够可靠依据。联网补充尚未配置，暂时不知道。';
      } else text = render(answer.text, answer.evidenceIds, evidence);
    } catch {
      if (signal?.aborted) return { kind: 'failed' };
      text = '模型或检索服务暂时不可用，请稍后重试。这不是知识库没有答案。';
    }
    if (signal?.aborted) return { kind: 'failed' };
    const sendStarted = performance.now();
    if (!store.transition(question.key, 'processing', 'sending')) return { kind: 'duplicate' };
    trace('send', 'started', sendStarted);
    try {
      const result = await transport.send(question, text);
      if (result.kind === 'confirmed') {
        trace('send', 'confirmed', sendStarted);
        store.transition(question.key, 'sending', 'sent');
        return { kind: 'replied', text };
      }
      trace('send', result.kind === 'unknown' ? 'uncertain' : 'failed', sendStarted, [], 'send');
      store.transition(question.key, 'sending', result.kind === 'unknown' ? 'uncertain' : 'failed');
      return { kind: result.kind === 'unknown' ? 'uncertain' : 'failed' };
    } catch {
      trace('send', 'uncertain', sendStarted, [], 'send');
      store.transition(question.key, 'sending', 'uncertain');
      return { kind: 'uncertain' };
    }
  }
}
