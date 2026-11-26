import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupScope } from '../src/agent/domain.ts';
import type { AgentContext, AnswerModel, Evidence, Transport } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { DemoModel, CommandCodeModel } from '../src/model/model.ts';
import { SEARCH_BUDGET } from '../src/knowledge/search-budget.ts';

const group = groupScope('101');
function event(messageId = 9, groupId = 101, addressed = true, userId = 7) {
  return { post_type: 'message', message_type: 'group', self_id: 42, user_id: userId, message_id: messageId, group_id: groupId,
    message: [...(addressed ? [{ type: 'at', data: { qq: '42' } }] : []), { type: 'text', data: { text: 'Agent memory 长期记忆怎么做？' } }] };
}

function fixture(model: AnswerModel = new DemoModel(), transport?: Transport) {
  const directory = mkdtempSync(join(tmpdir(), 'assistant-test-'));
  const store = new KnowledgeStore(join(directory, 'store.sqlite'));
  const sent: string[] = [];
  store.importSource(group, { key: 'public-guide', title: 'Agent memory', text: '# Agent memory\n\n## 长期记忆\n长期记忆保留跨会话信息，短期上下文只保留本轮信息。', kind: 'local' });
  const app = new Assistant({ store, model, groups: new Set([group]), selfId: '42', transport: transport ?? { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: '1' }; } } });
  return { store, app, sent, close() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('imported knowledge answers a group mention with a real source locator', async () => {
  const f = fixture();
  try { const result = await f.app.handle(event()); assert.equal(result.kind, 'replied'); assert.match(f.sent[0]!, /长期记忆/); assert.match(f.sent[0]!, /来源/); assert.match(f.sent[0]!, /Agent memory/); } finally { f.close(); }
});

test('ordinary, foreign-group, self and duplicate events do not produce extra replies', async () => {
  const f = fixture();
  try {
    for (const value of [event(1, 102), event(2, 101, false), event(3, 101, true, 42)]) assert.equal((await f.app.handle(value)).kind, 'ignored');
    await Promise.all([f.app.handle(event()), f.app.handle(event())]); assert.equal(f.sent.length, 1);
    assert.equal((await f.app.handle(event())).kind, 'duplicate');
  } finally { f.close(); }
});

test('another group private evidence is excluded before model invocation', async () => {
  let captured: readonly Evidence[] = [];
  const f = fixture({ async answer(_q, evidence) { captured = evidence; return { kind: 'unknown' }; } });
  try { f.store.importSource(groupScope('102'), { key: 'secret', title: 'secret', text: 'Agent memory PRIVATE_SYNTHETIC_SECRET', kind: 'local' }); await f.app.handle(event()); assert(captured.length > 0); assert(!JSON.stringify(captured).includes('PRIVATE_SYNTHETIC_SECRET')); } finally { f.close(); }
});

test('unknown citations do not publish model text or forged links', async () => {
  const f = fixture({ async answer() { return { kind: 'answered', text: 'FABRICATED_ANSWER', evidenceIds: ['missing'] }; } });
  try { await f.app.handle(event()); assert(!f.sent[0]!.includes('FABRICATED_ANSWER')); assert.match(f.sent[0]!, /无法核实/); } finally { f.close(); }
});

test('unused evidence is absent from displayed citations', async () => {
  const f = fixture();
  try { f.store.importSource(group, { key: 'other', title: 'Unused memory guide', text: 'memory 还有其他信息。', kind: 'local' }); await f.app.handle(event()); assert(!f.sent[0]!.includes('Unused memory guide')); } finally { f.close(); }
});

test('model failure is different from insufficient evidence', async () => {
  const f = fixture({ async answer() { throw new Error('sensitive-provider-diagnostic'); } });
  try { await f.app.handle(event()); assert.match(f.sent[0]!, /本次处理失败/); assert(!f.sent[0]!.includes('sensitive-provider-diagnostic')); } finally { f.close(); }
});

test('ambiguous send is recorded and is never automatically repeated', async () => {
  let attempts = 0;
  const f = fixture(new DemoModel(), { async send() { attempts++; return { kind: 'unknown' }; } });
  try { assert.equal((await f.app.handle(event())).kind, 'uncertain'); await f.app.handle(event()); await f.app.recover(); assert.equal(attempts, 1); assert.equal(f.store.state('42:101:9'), 'uncertain'); } finally { f.close(); }
});

test('CommandCode receives only the current question and bounded evidence', async () => {
  let requestBody = '';
  const model = new CommandCodeModel({ apiKey: 'synthetic-key', baseUrl: 'https://example.org/v1', model: 'synthetic-model' }, async (_input, init) => {
    requestBody = String(init?.body);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ kind: 'answered', text: '有依据的回答', evidenceIds: ['e1'] }) } }] });
  });
  const result = await model.answer('memory 怎么用', [{ id: 'e1', title: 'Memory', locator: 'section 1', text: '必要片段', kind: 'local' }]);
  assert.equal(result.kind, 'answered'); assert.match(requestBody, /必要片段/); assert(!requestBody.includes('synthetic-key')); assert(!requestBody.includes('group_id'));
});

test('citation headings never expose local absolute paths', async () => {
  const f = fixture();
  try {
    f.store.importSource(group, { key: 'public-guide', title: 'Agent memory', text: '# Agent memory\n\n## C:\\Users\\Alice\\private.md\n长期记忆保存跨会话信息。', kind: 'local' });
    await f.app.handle(event()); assert.match(f.sent[0]!, /来源/); assert(!f.sent[0]!.includes('C:\\Users')); assert(!f.sent[0]!.includes('Alice'));
  } finally { f.close(); }
});

test('oversized evidence cannot cross the model request boundary', async () => {
  let called = false;
  const model = new CommandCodeModel({ apiKey: 'synthetic-key', model: 'model', baseUrl: 'https://example.org' }, async () => { called = true; return Response.json({}); });
  const item = (id: string, length: number): Evidence => ({ id, title: 'title', locator: 'section', text: 'x'.repeat(length), kind: 'local' });
  await assert.rejects(model.answer('memory', [item('id', SEARCH_BUDGET.excerptChars + 1)]));
  await assert.rejects(model.answer('memory', Array.from({ length: SEARCH_BUDGET.evidenceCount + 1 }, (_, index) => item(`id-${index}`, 1))));
  await assert.rejects(model.answer('memory', Array.from({ length: Math.ceil(SEARCH_BUDGET.evidenceChars / SEARCH_BUDGET.excerptChars) + 1 }, (_, index) => item(`id-${index}`, SEARCH_BUDGET.excerptChars))));
  assert.equal(called, false);
});

test('partial knowledge is retained when web evidence completes the answer', async () => {
  const f = fixture();
  const seen: (readonly Evidence[])[] = [];
  let calls = 0;
  const sent: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { async answer(_q, evidence) { calls++; seen.push([...evidence]); return calls === 1 ? { kind: 'need-more' } : { kind: 'answered', text: '综合本地与公开信息的回答。', evidenceIds: evidence.map(item => item.id) }; } },
    supplement: { async retrieve() { return { kind: 'evidence', evidence: [{ id: 'web-id', title: '公开资料', locator: '网页', text: '公开记忆设计说明', kind: 'web', url: 'https://example.org/memory' }] }; } },
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'r' }; } },
  });
  try { await app.handle(event()); assert(seen.some(items => items.some(item => item.kind === 'local') && items.some(item => item.kind === 'web'))); assert.equal(sent.length, 1); assert.match(sent[0]!, /https:\/\/example.org\/memory/); } finally { f.close(); }
});

test('a search service failure is not presented as no reliable information', async () => {
  const f = fixture(); const sent: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42', model: { async answer() { return { kind: 'need-more' }; } }, supplement: { async retrieve() { return { kind: 'failed' }; } }, transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'r' }; } } });
  try { await app.handle(event()); assert.match(sent[0]!, /暂时不可用/); } finally { f.close(); }
});

test('agent chooses public search, incorporates evidence and stops at a grounded answer', async () => {
  const f = fixture(); const seen: string[] = []; const replies: string[] = []; let steps = 0;
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { throw new Error('legacy path used'); }, async act(_q, evidence) { steps++; return steps === 1 ? { kind: 'local-search' } : evidence.some(item => item.kind === 'web') ? { kind: 'answered', text: '公开资料补足了答案。', evidenceIds: [evidence.find(item => item.kind === 'web')!.id] } : { kind: 'search', query: 'Taylor Swift' }; } },
    supplement: { async retrieve(_q, query) { seen.push(query ?? ''); return { kind: 'evidence', evidence: [{ id: 'web:1', title: 'Source', locator: 'page', text: 'facts', kind: 'web', url: 'https://example.org' }] }; } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try { await app.handle({ ...event(), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'Taylor Swift 最新专辑' } }] }); assert.deepEqual(seen, ['Taylor Swift']); assert.equal(steps, 3); assert.match(replies[0]!, /公开资料补足/); } finally { f.close(); }
});

test('agent cannot send identifiers or credentials to public search and stops at the step cap', async () => {
  const f = fixture(); const queries: string[] = []; let steps = 0; const replies: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, _e, step) { steps++; return { kind: 'search', query: step === 1 ? 'QQ 123456789' : 'safe topic' }; } },
    supplement: { async retrieve(_q, query) { queries.push(query ?? ''); return { kind: 'empty' }; } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try { await app.handle({ ...event(), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '请查公开资料 QQ 123456789 相关问题' } }] }); assert.deepEqual(queries, []); assert.equal(steps, 2); assert.match(replies[0]!, /数据边界/); } finally { f.close(); }
});

test('untrusted page titles cannot add fabricated citation links', async () => {
  const f = fixture();
  try {
    f.store.importSource(group, { key: 'public-guide', title: 'Agent memory | https://attacker.example/fake', text: '长期记忆保存跨会话信息。', kind: 'web', url: 'https://example.org/real' });
    await f.app.handle(event()); assert(!f.sent[0]!.includes('attacker.example')); assert.match(f.sent[0]!, /https:\/\/example.org\/real/);
  } finally { f.close(); }
});

test('agent retains local and public evidence in either search order', async () => {
  for (const order of ['local-first', 'public-first'] as const) {
    const f = fixture(); let step = 0; let captured: readonly Evidence[] = [];
    const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
      model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, evidence) {
        captured = evidence;
        step++;
        if (step === 1) return order === 'local-first' ? { kind: 'local-search' } : { kind: 'search', query: 'Agent' };
        if (step === 2) return order === 'local-first' ? { kind: 'search', query: 'Agent' } : { kind: 'local-search' };
        return { kind: 'answered', text: '综合回答长期记忆用途。', evidenceIds: evidence.map(item => item.id) };
      } },
      supplement: { async retrieve() { return { kind: 'evidence', evidence: [{ id: 'web-id', title: 'Web', locator: 'page', text: '公开记忆说明', kind: 'web', url: 'https://example.org' }] }; } },
      transport: { async send() { return { kind: 'confirmed', messageId: '1' }; } },
    });
    try {
      await app.handle({ ...event(), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '请查公开资料，Agent memory 长期记忆怎么做？' } }] });
      assert(captured.some(item => item.kind === 'local'));
      assert(captured.some(item => item.kind === 'web'));
    } finally { f.close(); }
  }
});

test('agent keeps a grounded local answer when public search fails', async () => {
  const f = fixture(); const replies: string[] = []; let step = 0;
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, evidence) {
      step++;
      if (step === 1) return { kind: 'local-search' };
      if (step === 2) return { kind: 'search', query: 'memory' };
      return { kind: 'answered', text: '已有资料说明了长期记忆。', evidenceIds: evidence.map(item => item.id) };
    } },
    supplement: { async retrieve() { return { kind: 'failed' }; } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle(event());
    assert.match(replies[0]!, /已有资料说明了长期记忆/);
    assert.match(replies[0]!, /来源/);
    assert.match(replies[0]!, /公开检索暂时不可用/);
  } finally { f.close(); }
});

test('agent can reconsider an unknown result after empty local search', async () => {
  const f = fixture(); const replies: string[] = []; let step = 0;
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, evidence) {
      step++;
      if (step === 1) return { kind: 'local-search' };
      if (step === 2) return { kind: 'unknown' };
      if (step === 3) return { kind: 'search', query: '银河织梦' };
      return { kind: 'answered', text: '公开资料可以回答。', evidenceIds: evidence.map(item => item.id) };
    } },
    supplement: { async retrieve() { return { kind: 'evidence', evidence: [{ id: 'web-id', title: 'Web', locator: 'page', text: '公开资料', kind: 'web', url: 'https://example.org' }] }; } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle({ ...event(), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '银河织梦' } }] });
    assert.equal(step, 4);
    assert.match(replies[0]!, /公开资料可以回答/);
    assert.match(replies[0]!, /https:\/\/example.org/);
  } finally { f.close(); }
});

test('repeated unknown on empty local knowledge does not force public search', async () => {
  const f = fixture(); let step = 0; let searches = 0; const replies: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() {
      step++;
      if (step === 1) return { kind: 'local-search' };
      return { kind: 'unknown' };
    } },
    supplement: { async retrieve() { searches++; return { kind: 'evidence', evidence: [{ id: 'web-id', title: 'Web', locator: 'page', text: '公开资料', kind: 'web', url: 'https://example.org' }] }; } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle({ ...event(), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '我想问下年假怎么休' } }] });
    assert.equal(searches, 0);
    assert.match(replies[0]!, /现有证据不足以回答/);
  } finally { f.close(); }
});

test('invalid model action is retried within the turn budget without executing tools', async () => {
  const f = fixture(); let step = 0; let acknowledged = false; const replies: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, evidence, _step, context) {
      step++;
      if (step === 1) return { kind: 'invalid' };
      if (step === 2) { acknowledged = context.lastActionInvalid === true; return { kind: 'local-search' }; }
      return { kind: 'answered', text: '已有资料支持回答。', evidenceIds: evidence.map(item => item.id) };
    } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try { await app.handle(event()); assert.equal(acknowledged, true); assert.equal(step, 3); assert.match(replies[0]!, /已有资料支持回答/); } finally { f.close(); }
});

test('explicit local-only request does not call public search', async () => {
  for (const question of ['只查知识库 memory', '请勿上网 memory']) {
  const f = fixture(); let searches = 0; const replies: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() { return { kind: 'search', query: 'memory' }; } },
    supplement: { async retrieve() { searches++; return { kind: 'empty' }; } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle({ ...event(), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: question } }] });
    assert.equal(searches, 0);
    assert.match(replies[0]!, /未联网/);
  } finally { f.close(); }
  }
});

test('local search reports an empty result even when public evidence already exists', async () => {
  const f = fixture(); let step = 0; let localResult: string | undefined;
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, evidence, _step, context) {
      step++;
      if (step === 1) return { kind: 'search', query: '银河织梦' };
      if (step === 2) return { kind: 'local-search' };
      localResult = context.lastToolResult;
      return { kind: 'answered', text: '公开资料提供了信息。', evidenceIds: evidence.map(item => item.id) };
    } },
    supplement: { async retrieve() { return { kind: 'evidence', evidence: [{ id: 'web-id', title: 'Web', locator: 'page', text: '公开资料', kind: 'web', url: 'https://example.org' }] }; } },
    transport: { async send() { return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle({ ...event(), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '请查公开资料，银河织梦' } }] });
    assert.equal(localResult, 'empty');
  } finally { f.close(); }
});

test('failed public search remains a service failure after need-more or empty final action', async () => {
  for (const finalAction of ['need-more', 'empty-search'] as const) {
    const f = fixture(); const replies: string[] = []; let step = 0;
    const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
      model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() { step++; return step === 1 ? { kind: 'search', query: 'memory' } : { kind: finalAction === 'need-more' ? 'need-more' : 'unknown' }; } },
      supplement: { async retrieve() { return { kind: 'failed' }; } },
      transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
    });
    try {
      await app.handle({ ...event(), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '请查公开资料，Agent memory 长期记忆怎么做？' } }] });
      assert.match(replies[0]!, /公开检索服务暂时不可用/);
      assert(f.store.diagnostics(group, '9')?.some(item => item.stage === 'supplement' && item.result === 'failed' && item.errorCategory === 'supplement'));
    } finally { f.close(); }
  }
});

test('turn deadline aborts model work and prevents later actions', async () => {
  const f = fixture(); let calls = 0; const replies: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42', turnTimeoutMs: 10,
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, _e, _step, _context, signal) {
      calls++;
      await new Promise<void>((resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      return { kind: 'local-search' };
    } }, transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle({ ...event(), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '请查公开资料，Agent memory 长期记忆怎么做？' } }] });
    assert.equal(calls, 1);
    assert.equal(f.store.diagnostics(group, '9')?.some(item => item.stage === 'model' && item.result === 'cancelled'), true);
    assert.match(replies[0]!, /超时/);
  } finally { f.close(); }
});

test('repeated local search receives bounded tool state instead of leaking an internal reply', async () => {
  const f = fixture(); let step = 0; let lastContext: { toolsUsed: readonly string[] } | undefined; const replies: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, evidence, _step, context) {
      step++; lastContext = context;
      if (step < 3) return { kind: 'local-search' };
      return { kind: 'answered', text: '本地证据支持这个回答。', evidenceIds: evidence.map(item => item.id) };
    } }, transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle(event());
    assert.equal(step, 3);
    assert.deepEqual(lastContext?.toolsUsed, ['local-search']);
    assert(!replies[0]!.includes('Agent重复请求'));
  } finally { f.close(); }
});

test('repeated public searches execute once and stop within the production step budget', async () => {
  const f = fixture(); let steps = 0; let searches = 0; const replies: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() { steps++; return { kind: 'search', query: 'memory' }; } },
    supplement: { async retrieve() { searches++; return { kind: 'empty' }; } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle(event());
    assert(steps > 4 && steps <= SEARCH_BUDGET.steps);
    assert.equal(searches, 1);
    assert.equal(f.store.diagnostics(group, '9')?.filter(item => item.stage === 'supplement' && item.result === 'started').length, searches);
    assert.equal(replies.length, 1);
    assert.match(replies[0]!, /不知道|证据不足/);
  } finally { f.close(); }
});

test('agent can use new evidence after four earlier tool steps', async () => {
  const f = fixture(); let steps = 0; let searches = 0; let captured: readonly Evidence[] = []; const replies: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, evidence) {
      steps++; captured = evidence;
      if (steps === 1) return { kind: 'local-search' };
      if (steps <= 5) return { kind: 'search', query: ['Agent', 'memory', '长期记忆', '怎么做'][steps - 2]! };
      const web = evidence.find(item => item.kind === 'web');
      return { kind: 'answered', text: '新证据支持回答。', evidenceIds: web ? [web.id] : [] };
    } },
    supplement: { async retrieve() { searches++; return searches < 4 ? { kind: 'empty' } : { kind: 'evidence', evidence: [{ id: 'web:new', title: 'New source', locator: 'page', text: '新的公开依据', kind: 'web', url: 'https://example.org/new' }] }; } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle(event());
    assert.equal(steps, 6);
    assert.equal(searches, 4);
    assert(captured.some(item => item.kind === 'web'));
    assert.match(replies[0]!, /新证据支持回答/);
    assert.match(replies[0]!, /https:\/\/example\.org\/new/);
  } finally { f.close(); }
});

for (const itemChars of [100, 7000]) {
test(`supplement items of ${itemChars} characters are bounded before the model while local evidence survives`, async () => {
  const f = fixture(); let steps = 0; let captured: readonly Evidence[] = []; const replies: string[] = [];
  const web = Array.from({ length: 14 }, (_, index) => ({ id: `web:${index}`, title: 'Web source', locator: 'page', text: 'w'.repeat(itemChars), kind: 'web' as const, url: `https://example.org/${index}` }));
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, evidence) {
      steps++;
      if (steps === 1) return { kind: 'local-search' };
      if (steps === 2) return { kind: 'search', query: 'memory' };
      captured = evidence;
      return { kind: 'answered', text: '有界证据支持回答。', evidenceIds: evidence.map(item => item.id) };
    } },
    supplement: { async retrieve() { return { kind: 'evidence', evidence: web }; } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle(event());
    const total = captured.reduce((size, item) => size + item.text.length, 0);
    assert.equal(steps, 3);
    assert(captured.length <= SEARCH_BUDGET.evidenceCount);
    assert(total <= SEARCH_BUDGET.evidenceChars);
    if (itemChars === 100) assert.equal(captured.length, 12);
    else assert.equal(total, 48_000);
    assert(captured.every(item => item.text.length <= SEARCH_BUDGET.excerptChars));
    assert(captured.some(item => item.kind === 'local'));
    assert.equal(new Set(captured.map(item => item.id)).size, captured.length);
    assert(captured.every(item => item.id.startsWith('web:') ? web.some(source => source.id === item.id) : item.kind === 'local'));
    assert(web.every(item => item.text.length === itemChars));
    assert.match(replies[0]!, /有界证据支持回答/);
    assert.match(replies[0]!, /https:\/\/example\.org\/0/);
  } finally { f.close(); }
});
}

test('a thrown SDK tool failure stops further model calls and preserves failure diagnosis', async () => {
  const f = fixture(); let calls = 0; const replies: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act() { calls++; return { kind: 'search', query: 'memory' }; } },
    supplement: { async retrieve() { throw new Error('synthetic transport failure'); } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle({ ...event(), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '请查公开资料，Agent memory 长期记忆怎么做？' } }] });
    assert.equal(calls, 1);
    assert.equal(replies.length, 1);
    assert.match(replies[0]!, /服务暂时不可用/);
    assert(f.store.diagnostics(group, '9')?.some(item => item.stage === 'supplement' && item.result === 'failed' && item.errorCategory === 'supplement'));
  } finally { f.close(); }
});

test('first unknown after empty local search gets internal-policy-aware feedback and the final notice guides the user', async () => {
  const f = fixture(); let step = 0; let searches = 0; let feedback: AgentContext['feedback']; const replies: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, _evidence, _step, context) {
      step++;
      if (step === 1) return { kind: 'local-search' };
      if (step === 3) feedback = context.feedback;
      return { kind: 'unknown' };
    } },
    supplement: { async retrieve() { searches++; return { kind: 'empty' }; } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle({ ...event(), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '我想问下年假怎么休' } }] });
    assert.equal(searches, 0);
    assert.match(feedback?.message ?? '', /切勿公开搜索[\s\S]*unknown/);
    assert.match(replies[0]!, /现有证据不足以回答[\s\S]*群内知识库未查到[\s\S]*人事核实/);
  } finally { f.close(); }
});

test('punctuation-equivalent local-search queries are deduplicated with explicit feedback', async () => {
  const f = fixture(); let step = 0; let retrieves = 0; let feedback: AgentContext['feedback']; const replies: string[] = [];
  const retrieve = f.store.retrieve.bind(f.store);
  f.store.retrieve = (...args: Parameters<typeof retrieve>) => { retrieves++; return retrieve(...args); };
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, _evidence, _step, context) {
      step++;
      if (step === 1) return { kind: 'local-search', query: 'Annual Leave，请假！' };
      if (step === 2) return { kind: 'local-search', query: 'annual leave 请假' };
      if (step === 3) feedback = context.feedback;
      return { kind: 'unknown' };
    } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle(event());
    assert.equal(retrieves, 1);
    assert.match(feedback?.message ?? '', /该本地查询已执行/);
  } finally { f.close(); }
});

test('public search returning a web page excerpt guides the model to follow up with read-url when sections are missing', async () => {
  const f = fixture(); let step = 0; let feedback: AgentContext['feedback']; const replies: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { resolveTask: syntheticReadyTaskChoice, async answer() { return { kind: 'unknown' }; }, async act(_q, evidence, _step, context) {
      step++;
      if (step === 1) return { kind: 'local-search' };
      if (step === 2) return { kind: 'search', query: '云杉 SDK 3.4 限流' };
      if (step === 3) feedback = context.feedback;
      return { kind: 'answered', text: '公开网页已读。', evidenceIds: evidence.map(item => item.id) };
    } },
    supplement: { async retrieve() { return { kind: 'evidence', evidence: [{ id: 'web-id', title: '云杉 SDK 3.4 官方迁移说明', locator: '公开网页', text: '节选正文', kind: 'web', url: 'https://example.org/yunshan/v3-4' }] }; } },
    transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } },
  });
  try {
    await app.handle({ ...event(), message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '云杉 SDK 3.4 限流是多少' } }] });
    assert.equal(feedback?.code, 'tool-result');
    assert.match(feedback?.message ?? '', /read-url[\s\S]*完整正文/);
    assert.match(replies[0]!, /公开网页已读/);
  } finally { f.close(); }
});
