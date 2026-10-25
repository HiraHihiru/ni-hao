import type { AnswerModel, Evidence, GroupScope, Question, Supplement, Transport, TurnResult } from './domain.ts';
import { KnowledgeStore } from './store.ts';
import { parseGroupEvent } from './onebot.ts';

interface AssistantOptions {
  store: KnowledgeStore;
  model: AnswerModel;
  transport: Transport;
  groups: ReadonlySet<GroupScope>;
  selfId: string;
  supplement?: Supplement;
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
  if (!used.length || used.some(id => !sources.has(id)) || /https?:\/\/|file:\/\/|[A-Za-z]:[\\/]|\\\\/.test(text)) return '无法核实回答的来源，暂时不能给出可靠答案。';
  const references = used.map((id, index) => {
    const source = sources.get(id)!;
    const label = (value: string) => value.replace(/https?:\/\/\S+/gi, '(链接已省略)').replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s|]*/g, '(本地路径已省略)').replace(/[|\r\n\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 200);
    return `[${index + 1}] ${label(source.title)} | ${label(source.locator)}${source.url ? ` | ${source.url}` : ''}`;
  });
  return `${text.trim()}\n\n来源\n${references.join('\n')}`;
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
    let text: string;
    try {
      let evidence = store.retrieve(question.group, question.text, 4);
      let answer = await cancellable(() => model.answer(question.text, evidence), signal);
      if (answer.kind !== 'answered') {
        if (supplement) {
          const result = await cancellable(() => supplement.retrieve(question.text), signal);
          if (result.kind === 'failed') throw new Error('Web supplement unavailable');
          if (result.kind === 'denied') text = '现有知识不足，而且无法形成符合数据边界的联网查询。暂时不知道。';
          else if (result.kind === 'empty') text = '知识库和公开检索都没有找到可靠依据，暂时不知道。';
          else {
            evidence = [...evidence, ...result.evidence].slice(0, 7);
            answer = await cancellable(() => model.answer(question.text, evidence), signal);
            text = answer.kind === 'answered' ? render(answer.text, answer.evidenceIds, evidence) : '知识库和公开资料仍不足以支持可靠答案，暂时不知道。';
          }
        } else text = '现有知识库没有足够可靠依据。联网补充尚未配置，暂时不知道。';
      } else text = render(answer.text, answer.evidenceIds, evidence);
    } catch {
      if (signal?.aborted) return { kind: 'failed' };
      text = '模型或检索服务暂时不可用，请稍后重试。这不是知识库没有答案。';
    }
    if (signal?.aborted) return { kind: 'failed' };
    if (!store.transition(question.key, 'processing', 'sending')) return { kind: 'duplicate' };
    try {
      const result = await transport.send(question, text);
      if (result.kind === 'confirmed') {
        store.transition(question.key, 'sending', 'sent');
        return { kind: 'replied', text };
      }
      store.transition(question.key, 'sending', result.kind === 'unknown' ? 'uncertain' : 'failed');
      return { kind: result.kind === 'unknown' ? 'uncertain' : 'failed' };
    } catch {
      store.transition(question.key, 'sending', 'uncertain');
      return { kind: 'uncertain' };
    }
  }
}
