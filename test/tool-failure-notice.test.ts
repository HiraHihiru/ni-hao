import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope, SEARCH_EXCERPT_LOCATOR } from '../src/agent/domain.ts';
import type { AgentAction, AgentContext, Evidence, SupplementResult } from '../src/agent/domain.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';
import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';

const group = groupScope('101');
const scope = { selfId: '42', group, senderId: '7' };
const session = JSON.stringify(['42', '101', '7']);
const failed: SupplementResult = { kind: 'failed', failure: { kind: 'supplement', phase: 'search', code: 'network' } };
const deniedQuery = 'PRIVATE_CANARY_NOT_IN_QUESTION';
type Decision = (evidence: readonly Evidence[], step: number, context: AgentContext) => AgentAction | Promise<AgentAction>;

function event(id: number, text = '请搜索白鹭专业版并发数') {
  return { post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, group_id: 101, message_id: id,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] };
}

function fixture(decide: Decision, result: SupplementResult | ((call: number) => SupplementResult) = failed, turnTimeoutMs?: number) {
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  const searches: string[] = [];
  const contexts: AgentContext[] = [];
  const app = new Assistant({ store, selfId: '42', groups: new Set([group]), turnTimeoutMs,
    model: {
      resolveTask: syntheticReadyTaskChoice,
      async answer() { throw new Error('Agent only'); },
      async act(_question, evidence, step, context) { contexts.push(structuredClone(context)); return decide(evidence, step, context); },
    },
    supplement: { async retrieve(_question, query) { searches.push(query!); return typeof result === 'function' ? result(searches.length) : result; } },
    transport: { async send(_question, text) { sent.push(text); return { kind: 'confirmed', messageId: `reply-${sent.length}` }; } },
  });
  return { store, app, sent, searches, contexts };
}

function assertNotice(f: ReturnType<typeof fixture>, messageId = '1') {
  assert.equal(f.sent.length, 1);
  assert.equal(f.store.state(`42:101:${messageId}`), 'sent');
  const memory = f.store.memory.snapshot(scope);
  assert.equal(memory.timeline?.find(item => item.messageId === messageId)?.state, 'confirmed-notice');
  assert.equal(memory.interactions.some(item => item.messageId === messageId), false);
  assert.deepEqual(f.store.observeConversation(session).history, []);
}

test('failed public search discloses empty local retrieval without inventing a local lookup', async () => {
  for (const local of [false, true]) {
    const f = fixture((_evidence, step) => step === 1 ? { kind: 'search', query: '白鹭专业版' }
      : local && step === 2 ? { kind: 'local-search', query: '白鹭专业版' } : { kind: 'unknown' });
    try {
      await f.app.handle(event(1));
      assert.match(f.sent[0]!, /公开检索.*(?:失败|不可用)/u);
      assert.match(f.sent[0]!, /未取得可用公开资料/u);
      if (local) assert.match(f.sent[0]!, /本地检索.*未找到.*答案/u);
      else assert.doesNotMatch(f.sent[0]!, /本地检索/u);
      assertNotice(f);
    } finally { f.store.close(); }
  }
});

test('unreadable search results report a page failure even after a later rejected query', async () => {
  const f = fixture((_evidence, step) => step === 1 ? { kind: 'search', query: '白鹭专业版' }
    : step === 2 ? { kind: 'search', query: deniedQuery } : { kind: 'unknown' },
  { kind: 'failed', failure: { kind: 'supplement', phase: 'page', code: 'network' } });
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.searches, ['白鹭专业版']);
    assert.match(f.sent[0]!, /(?:找到|搜到).*?(?:网页|结果)/u);
    assert.match(f.sent[0]!, /(?:未能|无法).*?读取/u);
    assert.doesNotMatch(f.sent[0]!, /服务暂时不可用/u);
    assertNotice(f);
  } finally { f.store.close(); }
});

test('an inconclusive excerpt leaves the page-read notice after rejected search retries', async () => {
  const f = fixture((_evidence, step) => ({ kind: 'search', query: step === 1 ? '白鹭专业版' : deniedQuery }), {
    kind: 'evidence',
    evidence: [{ id: 'web-excerpt:1', kind: 'web', title: '白鹭品牌介绍', locator: SEARCH_EXCERPT_LOCATOR, text: '白鹭品牌提供多款产品。', url: 'https://example.org/brand' }],
    pageFailures: [{ candidate: 1, code: 'challenge', httpStatus: 403 }],
  });
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.searches, ['白鹭专业版']);
    assert.match(f.sent[0]!, /原网页未能读取.*现有证据不足/u);
    assert.doesNotMatch(f.sent[0]!, /来源|服务暂时不可用/u);
    assertNotice(f);
  } finally { f.store.close(); }
});

test('a failed search followed by acquired public material does not claim no material was obtained', async () => {
  const f = fixture((_evidence, step) => ({ kind: 'search', query: step === 1 ? '白鹭专业版' : step === 2 ? '白鹭专业版并发数' : deniedQuery }), call => call === 1 ? failed
    : { kind: 'evidence', evidence: [{ id: 'public-1', kind: 'web', title: '产品概述', locator: '正文', text: '白鹭专业版是一项服务。', url: 'https://example.com/guide' }] });
  try {
    await f.app.handle(event(1));
    assert.equal(f.searches.length, 2);
    assert.match(f.sent[0]!, /部分公开检索失败/u);
    assert.match(f.sent[0]!, /已取得.*公开资料/u);
    assert.doesNotMatch(f.sent[0]!, /未取得可用公开资料/u);
    assertNotice(f);
  } finally { f.store.close(); }
});

test('open clarification after failed public and empty local searches discloses both results without a speculative cause', async () => {
  const f = fixture((_evidence, step) => step === 1 ? { kind: 'search', query: '白鹭专业版' } : step === 2 ? { kind: 'local-search', query: '白鹭专业版' }
    : { kind: 'clarify', task: 'current', text: '未能找到，可能有多个同名对象，请给官网。', options: [] });
  try {
    await f.app.handle(event(1));
    assert.match(f.sent[0]!, /公开检索.*不可用/u);
    assert.match(f.sent[0]!, /本地检索也未找到相关答案/u);
    assert.doesNotMatch(f.sent[0]!, /可能|同名/u);
    assert.equal(f.store.observeConversation(session).pending?.prompt, f.sent[0]);
  } finally { f.store.close(); }
});

test('actual failed search survives later rejected proposals without sending their private text', async () => {
  const f = fixture((_evidence, step) => ({ kind: 'search', query: step === 1 ? '白鹭专业版' : deniedQuery }));
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.searches, ['白鹭专业版']);
    assert.equal(f.contexts.length, 3);
    assert.equal(f.contexts[1]!.lastToolResult, 'failed');
    assert.equal(f.contexts[2]!.lastToolResult, 'denied');
    assert.deepEqual(f.store.diagnostics(group, '1')?.filter(item => item.stage === 'supplement').map(item => item.result), ['started', 'failed']);
    console.log(JSON.stringify({ case: 'failed-then-denied', reply: f.sent[0], searches: f.searches }));
    assert.match(f.sent[0]!, /公开检索.*(?:不可用|失败)/u);
    assert.doesNotMatch(f.sent[0]!, /PRIVATE_CANARY|符合数据边界/u);
    assertNotice(f);
    assert.deepEqual(await f.app.handle(event(1)), { kind: 'duplicate' });
    assert.equal(f.sent.length, 1);
  } finally { f.store.close(); }
});

test('rejected proposals alone retain policy notice and never fabricate a service failure', async () => {
  const f = fixture(() => ({ kind: 'search', query: deniedQuery }));
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.searches, []);
    assert.equal(f.contexts.length, 2);
    console.log(JSON.stringify({ case: 'denied-only', reply: f.sent[0], searches: f.searches }));
    assert.match(f.sent[0]!, /符合数据边界/u);
    assert.doesNotMatch(f.sent[0]!, /不可用|发生失败|PRIVATE_CANARY/u);
    assertNotice(f);
  } finally { f.store.close(); }
});

for (const result of [{ kind: 'empty' }, { kind: 'denied' }] as const) {
  test(`${result.kind} search followed by rejected proposals is not a failed search`, async () => {
    const f = fixture((_evidence, step) => ({ kind: 'search', query: step === 1 ? '白鹭专业版' : deniedQuery }), result);
    try {
      await f.app.handle(event(1));
      assert.deepEqual(f.searches, ['白鹭专业版']);
      assert.match(f.sent[0]!, /符合数据边界/u);
      assert.doesNotMatch(f.sent[0]!, /不可用|发生失败/u);
      assertNotice(f);
    } finally { f.store.close(); }
  });
}

test('forbidden public web never executes the service or reports it as unavailable', async () => {
  const f = fixture(() => ({ kind: 'search', query: '白鹭专业版' }));
  try {
    await f.app.handle(event(1, '不要联网，白鹭专业版并发数'));
    assert.deepEqual(f.searches, []);
    assert.match(f.sent[0]!, /按照你的要求未联网/u);
    assert.doesNotMatch(f.sent[0]!, /不可用|发生失败/u);
    assertNotice(f);
  } finally { f.store.close(); }
});

test('failure followed by duplicate search attempts retains failure at the original action limit', async () => {
  const f = fixture(() => ({ kind: 'search', query: '白鹭专业版' }));
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.searches, ['白鹭专业版']);
    assert.equal(f.contexts.length, 8);
    assert.match(f.sent[0]!, /公开检索.*(?:不可用|失败)/u);
    assertNotice(f);
  } finally { f.store.close(); }
});

test('failure followed by empty local retrieval retains failure at the original action limit', async () => {
  const f = fixture((_evidence, step) => step === 1 ? { kind: 'search', query: '白鹭专业版' } : { kind: 'local-search', query: `本地空资料${step}` });
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.searches, ['白鹭专业版']);
    assert.equal(f.contexts.length, 8);
    assert.match(f.sent[0]!, /公开检索.*(?:不可用|失败)/u);
    assertNotice(f);
  } finally { f.store.close(); }
});

test('a last-step empty public result cannot erase an earlier failed public request', async () => {
  const f = fixture((_evidence, step) => step === 1 ? { kind: 'search', query: '白鹭专业版' } : step === 8 ? { kind: 'search', query: '并发数' } : { kind: 'local-search', query: `空资料${step}` }, call => call === 1 ? failed : { kind: 'empty' });
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.searches, ['白鹭专业版', '并发数']);
    assert.equal(f.contexts.length, 8);
    assert.match(f.sent[0]!, /公开检索.*(?:不可用|失败)/u);
    assertNotice(f);
  } finally { f.store.close(); }
});

test('empty public search without failure reports no evidence rather than service unavailability', async () => {
  const f = fixture((_evidence, step) => step === 1 ? { kind: 'search', query: '白鹭专业版' } : { kind: 'unknown' }, { kind: 'empty' });
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.searches, ['白鹭专业版']);
    assert.match(f.sent[0]!, /证据不足/u);
    assert.doesNotMatch(f.sent[0]!, /不可用|发生失败/u);
  } finally { f.store.close(); }
});

test('a failure notice preserves pending choices, confirmed history, and their original expiry', async () => {
  let seed = true;
  const f = fixture((_evidence, step) => seed ? { kind: 'clarify', task: 'current', text: '你选择哪个版本？', options: ['入门版', '专业版'] } : { kind: 'search', query: step === 1 ? '白鹭专业版' : deniedQuery });
  try {
    await f.app.handle(event(1, '白鹭哪个版本适合？'));
    const before = f.store.observeConversation(session);
    assert.ok(before.pending);
    seed = false;
    await f.app.handle(event(2));
    assert.deepEqual(f.searches, ['白鹭专业版']);
    assert.equal(f.sent.length, 2);
    assert.match(f.sent[1]!, /公开检索.*(?:不可用|失败)/u);
    assert.deepEqual(f.store.observeConversation(session), before);
    assert.equal(f.store.memory.snapshot(scope).timeline?.find(item => item.messageId === '2')?.state, 'confirmed-notice');
  } finally { f.store.close(); }
});

test('invalid model actions at the action limit retain the established model format notice', async () => {
  const f = fixture((_evidence, step) => step === 1 ? { kind: 'search', query: '白鹭专业版' } : { kind: 'invalid' });
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.searches, ['白鹭专业版']);
    assert.equal(f.contexts.length, 8);
    assert.match(f.sent[0]!, /模型.*格式/u);
    assertNotice(f);
  } finally { f.store.close(); }
});

test('a supported local answer after failed search keeps citations and the degradation notice', async () => {
  const f = fixture((evidence, step) => step === 1 ? { kind: 'search', query: '白鹭专业版' } : step === 2 ? { kind: 'local-search', query: '白鹭专业版' } : { kind: 'answered', text: '白鹭专业版支持12个并发任务。', evidenceIds: evidence.map(item => item.id) });
  f.store.importSource(group, { key: 'guide', title: '白鹭操作手册', text: '白鹭专业版支持12个并发任务。', kind: 'local' });
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.searches, ['白鹭专业版']);
    assert.equal(f.contexts.length, 3);
    assert.match(f.sent[0]!, /^白鹭专业版支持12个并发任务。/u);
    assert.match(f.sent[0]!, /来源\n\[1\] 白鹭操作手册/u);
    assert.match(f.sent[0]!, /公开检索暂时不可用，以上仅回答已有依据的部分/u);
    assert.equal(f.store.memory.snapshot(scope).timeline?.[0]?.state, 'confirmed-answer');
    assert.equal(f.store.observeConversation(session).history.length, 2);
  } finally { f.store.close(); }
});

test('caller cancellation still suppresses delivery after an actual search failure', async () => {
  const controller = new AbortController();
  const f = fixture((_evidence, step) => {
    if (step === 1) return { kind: 'search', query: '白鹭专业版' };
    controller.abort();
    return { kind: 'search', query: deniedQuery };
  });
  try {
    assert.deepEqual(await f.app.handle(event(1), controller.signal), { kind: 'failed' });
    assert.deepEqual(f.searches, ['白鹭专业版']);
    assert.deepEqual(f.sent, []);
  } finally { f.store.close(); }
});

test('turn deadline still takes precedence over an earlier search failure', async () => {
  const f = fixture(async (_evidence, step) => {
    if (step === 1) return { kind: 'search', query: '白鹭专业版' };
    await new Promise(resolve => setTimeout(resolve, 50));
    return { kind: 'search', query: deniedQuery };
  }, failed, 20);
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.searches, ['白鹭专业版']);
    assert.match(f.sent[0]!, /超时/u);
    assert.doesNotMatch(f.sent[0]!, /符合数据边界/u);
    assertNotice(f);
  } finally { f.store.close(); }
});

test('a later model request failure retains its established notice over an earlier search failure', async () => {
  const f = fixture((_evidence, step) => {
    if (step === 1) return { kind: 'search', query: '白鹭专业版' };
    throw new ModelFailureError({ kind: 'request', code: 'http', httpStatus: 429 });
  });
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.searches, ['白鹭专业版']);
    assert.match(f.sent[0]!, /模型请求受限/u);
    assert.doesNotMatch(f.sent[0]!, /符合数据边界/u);
    assertNotice(f);
  } finally { f.store.close(); }
});

test('option clarification after partial sibling page failure omits the insufficient-evidence banner', async () => {
  const f = fixture((_evidence, step) => step === 1 ? { kind: 'local-search', query: '今年10月新番' }
    : step === 2 ? { kind: 'search', query: '今年10月新番' }
    : { kind: 'clarify', task: 'current', text: '请选择年份', options: ['2026年10月新番', '2025年10月新番'] }, {
    kind: 'evidence',
    evidence: [{ id: 'web:1', kind: 'web', title: '2026年10月新番', locator: '公开网页', text: '2026年10月新番列表。', url: 'https://example.org/2026' }],
    pageFailures: [{ candidate: 2, code: 'http-status', httpStatus: 403 }],
  });
  try {
    await f.app.handle(event(1, '今年10月新番，热度比较高的有哪些'));
    assert.equal(f.sent[0], '请确认你指的是以下哪个对象或条件。\n1. 2026年10月新番\n2. 2025年10月新番');
  } finally { f.store.close(); }
});

test('punctuation-equivalent public queries are deduplicated within one turn', async () => {
  const f = fixture((_evidence, step) => step === 1 ? { kind: 'search', query: '今年10月新番 热度比较高的有哪些' }
    : step === 2 ? { kind: 'search', query: '今年10月新番，热度比较高的有哪些' }
    : { kind: 'unknown' }, {
    kind: 'evidence',
    evidence: [{ id: 'web:1', kind: 'web', title: '2026年10月新番', locator: '公开网页', text: '片单信息。', url: 'https://example.org/2026' }],
  });
  try {
    await f.app.handle(event(1, '请搜索今年10月新番，热度比较高的有哪些'));
    assert.equal(f.searches.length, 1);
  } finally { f.store.close(); }
});

test('denied public search followed by unknown explains the boundary without inventing a service failure', async () => {
  const f = fixture((_evidence, step) => step === 1 ? { kind: 'search', query: '白鹭专业版' } : { kind: 'unknown' }, { kind: 'denied' });
  try {
    await f.app.handle(event(1));
    assert.deepEqual(f.searches, ['白鹭专业版']);
    assert.match(f.sent[0]!, /符合数据边界/u);
    assert.match(f.sent[0]!, /本地知识库没有相关资料/u);
    assert.match(f.sent[0]!, /无法确认[\s\S]*不会凭空/u);
    assert.doesNotMatch(f.sent[0]!, /不可用|发生失败|PRIVATE_CANARY/u);
    assertNotice(f);
  } finally { f.store.close(); }
});

test('failed public search keeps precedence over a later denied search when the model returns unknown', async () => {
  const f = fixture((_evidence, step) => step === 1 ? { kind: 'search', query: '白鹭专业版' } : step === 2 ? { kind: 'search', query: '白鹭专业版并发数' } : { kind: 'unknown' },
    call => call === 1 ? failed : { kind: 'denied' });
  try {
    await f.app.handle(event(1));
    assert.equal(f.searches.length, 2);
    assert.match(f.sent[0]!, /公开检索.*(?:不可用|失败)/u);
    assert.doesNotMatch(f.sent[0]!, /符合数据边界/u);
    assertNotice(f);
  } finally { f.store.close(); }
});
