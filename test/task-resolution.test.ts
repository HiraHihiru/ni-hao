import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AgentAction, AgentContext, Evidence, TaskChoice, TaskChoiceInput } from '../src/agent/domain.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';

const group = groupScope('101');
const session = JSON.stringify(['42', '101', '7']);
const question = '不联网，白鹭这个版本最多能同时运行几个任务？';
const draft = '入门版支持4个并发任务，专业版支持12个并发任务。';
const clarify = { kind: 'clarify' as const, task: 'current' as const, text: '你指的是哪个版本？', options: ['入门版', '专业版'] };
function event(id: number, text = question, user = 7) {
  return { post_type: 'message', message_type: 'group', self_id: 42, user_id: user, group_id: 101, message_id: id,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] };
}
function fixture(resolveTask: (input: TaskChoiceInput, signal?: AbortSignal) => Promise<TaskChoice>, act?: (question: string, evidence: readonly Evidence[], step: number, context: AgentContext) => AgentAction, turnTimeoutMs?: number) {
  const store = new KnowledgeStore(':memory:');
  store.importSource(group, { key: 'guide', title: '白鹭操作手册', text: '白鹭入门版支持4个并发任务，专业版支持12个并发任务。维护窗口每周四03:20，两个版本都持续25分钟。', kind: 'local' });
  const sent: string[] = [];
  const resolutions: TaskChoiceInput[] = [];
  const actions: { question: string; step: number }[] = [];
  const model = {
    async answer() { return { kind: 'unknown' as const }; },
    async act(question: string, evidence: readonly Evidence[], step: number, context: AgentContext): Promise<AgentAction> {
      actions.push({ question, step });
      return act?.(question, evidence, step, context) ?? (step === 1 ? { kind: 'local-search', query: '白鹭' } : { kind: 'answered', text: draft, evidenceIds: evidence.map(item => item.id) });
    },
    async resolveTask(input: TaskChoiceInput, signal?: AbortSignal) { resolutions.push(structuredClone(input)); return resolveTask(input, signal); },
  };
  const app = new Assistant({ store, model, selfId: '42', turnTimeoutMs, groups: new Set([group]), transport: { async send(_question, text) { sent.push(text); return { kind: 'confirmed', messageId: `reply-${sent.length}` }; } } });
  return { store, model, app, sent, resolutions, actions };
}

test('actual Assistant replaces an unchecked multi-version draft with confirmed clarification and pending', async () => {
  const f = fixture(async () => clarify);
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.sent, ['请确认你指的是以下哪个对象或条件。\n1. 入门版\n2. 专业版']);
    assert.equal(f.resolutions.length, 1);
    assert.equal(f.store.readConversation(session).pending?.originalQuestion, question);
    assert.equal(f.store.readConversation(session).pending?.prompt, '请确认你指的是以下哪个对象或条件。');
    assert.deepEqual(f.store.readConversation(session).pending?.options, clarify.options);
  } finally { f.store.close(); }
});

for (const selectedQuestion of ['不联网，白鹭专业版允许多少并发任务？', '不联网，比较白鹭入门版和专业版并发数。', '不联网，白鹭什么时候维护，持续多久？']) {
  test(`ready releases the exact saved cited draft for ${selectedQuestion}`, async () => {
    const f = fixture(async input => { input.evidence[0]!.text = 'MUTATED_RESOLVER_INPUT'; return { kind: 'ready' }; });
    try {
      await f.app.handle(event(1, selectedQuestion));
      assert.equal(f.sent[0], `${draft}\n\n来源\n[1] 白鹭操作手册 | 正文 · 行 1-1`);
      assert.equal(f.resolutions.length, 1);
      assert.deepEqual(Object.keys(f.resolutions[0]!).sort(), ['conversation', 'evidence', 'localQuestion']);
      assert.deepEqual(Object.keys(f.resolutions[0]!.conversation), ['history']);
      assert.deepEqual(f.store.diagnostics(group, '1')?.filter(item => item.stage === 'task-resolution').map(item => item.result), ['started', 'ok']);
      assert.equal(f.store.readConversation(session).pending, undefined);
    } finally { f.store.close(); }
  });
}

for (const continuation of ['我说的是专业版，不联网。', '第二个']) {
  test(`confirmed clarification resumes with fresh retrieval after ${continuation}`, async () => {
    let checks = 0;
    const f = fixture(async () => ++checks === 1 ? clarify : { kind: 'ready' }, (_question, evidence, step) => step === 1 ? { kind: 'local-search', query: '白鹭' } : { kind: 'answered', text: checks ? '专业版支持12个并发任务。' : draft, evidenceIds: evidence.map(item => item.id) });
    try {
      await f.app.handle(event(1));
      await f.app.handle(event(2, continuation));
      assert.match(f.sent[1]!, /^专业版支持12个并发任务。\n\n来源/);
      assert.equal(checks, 2);
      assert.equal(f.actions.filter(item => item.step === 1).length, 2);
      assert.equal(f.resolutions[1]!.conversation.pending?.originalQuestion, question);
      assert.equal(f.store.readConversation(session).pending, undefined);
      if (continuation === '第二个') assert.match(f.resolutions[1]!.localQuestion, /用户选择：专业版/);
      else assert.equal(f.resolutions[1]!.localQuestion, continuation);
    } finally { f.store.close(); }
  });
}

for (const draftStep of [7, 8]) {
  test(`draft at step ${draftStep} respects the original eight-step budget`, async () => {
    const f = fixture(async () => ({ kind: 'ready' }), (_question, evidence, step) => step === 1 ? { kind: 'local-search', query: '白鹭' } : step < draftStep ? { kind: 'invalid' } : { kind: 'answered', text: draft, evidenceIds: evidence.map(item => item.id) });
    try {
      await f.app.handle(event(1));
      assert.equal(f.actions.length, draftStep);
      assert.equal(f.resolutions.length, draftStep === 7 ? 1 : 0);
      if (draftStep === 7) assert.match(f.sent[0]!, /^入门版支持4个并发任务/);
      else {
        assert.doesNotMatch(f.sent[0]!, /入门版支持4个/);
        assert.match(f.sent[0]!, /步数已用尽/);
        assert.deepEqual(f.store.readConversation(session).history, []);
      }
    } finally { f.store.close(); }
  });
}

for (const invalid of [{ kind: 'ready', text: 'REPLACEMENT_FACT' }, { ...clarify, task: 'pending' }, { ...clarify, options: ['入门版', '入门版'] }, { ...clarify, text: 'https://injected.example' }]) {
  test(`invalid resolver result fails closed without retry: ${JSON.stringify(invalid)}`, async () => {
    const f = fixture(async () => invalid as TaskChoice);
    try {
      await f.app.handle(event(1));
      assert.equal(f.resolutions.length, 1);
      assert.equal(f.actions.length, 2);
      assert.doesNotMatch(f.sent[0]!, /入门版支持4个|REPLACEMENT_FACT/);
      assert.match(f.sent[0]!, /格式无效/);
      assert.deepEqual(f.store.readConversation(session), { history: [] });
      assert.equal(f.store.diagnostics(group, '1')?.find(item => item.stage === 'task-resolution' && item.result === 'invalid')?.failure?.kind, 'format');
    } finally { f.store.close(); }
  });
}

test('a JavaScript agent missing the required resolver cannot publish a fact draft', async () => {
  const f = fixture(async () => ({ kind: 'ready' }));
  Reflect.deleteProperty(f.model, 'resolveTask');
  try {
    await f.app.handle(event(1));
    assert.doesNotMatch(f.sent[0]!, /入门版支持4个/);
    assert.match(f.sent[0]!, /格式无效/);
  } finally { f.store.close(); }
});

test('a JavaScript forTurn adapter cannot downgrade an agent into unchecked legacy answering', async () => {
  const f = fixture(async () => ({ kind: 'ready' }));
  let answers = 0;
  Reflect.set(f.model, 'forTurn', () => ({ async answer() { answers++; return { kind: 'answered', text: 'UNCHECKED_ADAPTER_FACT', evidenceIds: ['irrelevant'] }; } }));
  try {
    await f.app.handle(event(1));
    assert.equal(answers, 0);
    assert.equal(f.actions.length, 0);
    assert.match(f.sent[0]!, /格式无效/);
    assert.doesNotMatch(f.sent[0]!, /UNCHECKED_ADAPTER_FACT/);
  } finally { f.store.close(); }
});

test('resolver receives only the current sender conversation slice even when epochs exist', async () => {
  const f = fixture(async () => clarify);
  Reflect.set(f.model, 'promptIdentity', 'SYNTHETIC_CONTEXT_IDENTITY');
  try {
    await f.app.handle(event(1));
    assert(f.store.readConversation(session).promptEpoch);
    await f.app.handle(event(2, '版本还没有选好'));
    assert.deepEqual(Object.keys(f.resolutions[1]!.conversation).sort(), ['history', 'pending']);
    await f.app.handle(event(3, '不联网，白鹭这个版本能运行几个任务？', 8));
    assert.deepEqual(f.resolutions[2]!.conversation, { history: [] });
    assert.equal(f.resolutions[2]!.localQuestion, '不联网，白鹭这个版本能运行几个任务？');
    assert.doesNotMatch(JSON.stringify(f.resolutions), /promptEpoch|browser|SYNTHETIC_CONTEXT_IDENTITY|publicOrigin|toolPolicy/);
  } finally { f.store.close(); }
});

test('legacy answer-only models retain their existing delivery path without task resolution', async () => {
  const f = fixture(async () => ({ kind: 'ready' }));
  let answers = 0;
  const app = new Assistant({ store: f.store, selfId: '42', groups: new Set([group]), model: { async answer(_question, evidence) { answers++; return { kind: 'answered', text: draft, evidenceIds: evidence.map(item => item.id) }; } }, transport: { async send(_question, text) { f.sent.push(text); return { kind: 'confirmed', messageId: 'reply' }; } } });
  try {
    await app.handle(event(1));
    assert.equal(answers, 1);
    assert.equal(f.resolutions.length, 0);
    assert.match(f.sent[0]!, /^入门版支持4个并发任务/);
  } finally { f.store.close(); }
});

test('resolver request failure stays a notice and preserves existing pending', async () => {
  let checks = 0;
  const f = fixture(async () => {
    if (++checks === 1) return clarify;
    throw new ModelFailureError({ kind: 'request', code: 'http', httpStatus: 429 });
  });
  try {
    await f.app.handle(event(1));
    const before = f.store.readConversation(session);
    await f.app.handle(event(2, '专业版'));
    assert.match(f.sent[1]!, /请求受限/);
    assert.deepEqual(f.store.readConversation(session), before);
    assert.equal(checks, 2);
  } finally { f.store.close(); }
});

test('resolver cancellation and memory revision changes suppress the saved draft', async () => {
  for (const reason of ['cancel', 'memory'] as const) {
    const controller = new AbortController();
    const f = fixture(async () => {
      if (reason === 'cancel') controller.abort();
      else f.store.memory.execute({ selfId: '42', group, senderId: '7' }, 'mutation', { kind: 'remember', text: '新偏好' }, Date.now());
      return { kind: 'ready' };
    });
    try {
      assert.equal((await f.app.handle(event(1), controller.signal)).kind, 'failed');
      assert.equal(f.sent.length, 0);
      assert.deepEqual(f.store.readConversation(session), { history: [] });
    } finally { f.store.close(); }
  }
});

test('resolver shares the original turn deadline and does not retry after timeout', async () => {
  const keepAlive = setTimeout(() => undefined, 1000);
  const f = fixture(async (_input, signal) => new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })), undefined, 35);
  try {
    await f.app.handle(event(1));
    assert.equal(f.resolutions.length, 1);
    assert.equal(f.actions.length, 2);
    assert.match(f.sent[0]!, /超时/);
    assert.doesNotMatch(f.sent[0]!, /入门版支持4个/);
    assert.equal(f.store.diagnostics(group, '1')?.find(item => item.stage === 'task-resolution' && item.result === 'cancelled')?.failure?.code, 'timeout');
  } finally { clearTimeout(keepAlive); f.store.close(); }
});

test('unknown, invalid citations and non-fact terminals never request task resolution', async () => {
  const cases: [string, AgentAction][] = [
    ['你好', { kind: 'chat', text: '你好。' }], ['你是什么模型', { kind: 'self-info', topic: 'runtime' }],
    ['有哪些资料', { kind: 'source-list' }], ['写一首小诗', { kind: 'contextual', basis: 'creative', text: '春风过小桥。' }],
    ['不联网白鹭', { kind: 'unknown' }], ['不联网白鹭', { kind: 'answered', text: 'INVALID_FACT', evidenceIds: ['missing'] }],
  ];
  for (const [text, action] of cases) {
    const f = fixture(async () => { assert.fail('non-fact terminal requested resolver'); }, (_question, _evidence, step) => step === 1 ? { kind: 'local-search', query: '白鹭' } : action);
    try { await f.app.handle(event(1, text)); assert.equal(f.resolutions.length, 0); } finally { f.store.close(); }
  }
});
